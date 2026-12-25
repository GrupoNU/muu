import { open } from "@op-engineering/op-sqlite";

import { nativeStores } from "../../modules/muu-store";
import { openDatabase, StoreError, type Connection, type Kind } from "../../src/store/db";
import { opSqlite } from "../../src/store/opSqlite";
import type { AccountStore } from "../../src/store/stores";

export * from "../../src/net/wire";

/**
 * In a test build only (metro.config.js): the real folders, keys and library, on a real
 * phone. It says what it finds in the log, and leaves its files for run.mjs to look at
 * from outside. All of it is invented, and in stores of its own.
 */
const say = (line: string): void => {
  console.log(`MUUSTORE ${line}`);
};

/** What no file of the app may have in clear. run.mjs looks for the same words. */
const SUBJECT = "zanahorias confidenciales 7731";
const ADDRESS = "nobody.7731@example.com";
const SERVER = "https://mail.store-check.example";

let failed = 0;
async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    const found = await work();
    if (found === false) throw new Error("no");
    say(`ok ${name}${found === undefined || found === true ? "" : `: ${JSON.stringify(found)}`}`);
  } catch (error) {
    failed += 1;
    say(`FAIL ${name}: ${error instanceof StoreError ? `${error.trouble} ${String(error.code)}` : String(error)}`);
  }
}

const refused = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
  } catch (error) {
    return error instanceof StoreError ? `${error.trouble} ${String(error.code)}` : String(error).slice(0, 160);
  }
  throw new Error("it was let through");
};

async function run(): Promise<void> {
  const stores = nativeStores;
  if (stores === undefined) throw new Error("There are no stores in this build");
  // The app's own keeper is starting, and what is made here has no record: it would set it
  // aside in the middle of the test. It is seen doing that with a store that is empty first.
  await check("a store without a record and with nothing in it is tidied away by the app", async () => {
    const probe = `probe${Date.now().toString(36)}`;
    await stores.create(probe, SERVER, ADDRESS);
    for (let waited = 0; waited < 120; waited += 1) {
      if (!(await stores.stores()).includes(probe)) return true;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  });
  const store = `check${Date.now().toString(36)}`;
  let account: AccountStore | undefined;
  await check("a store is made, and opens with its keys", async () => {
    await stores.create(store, SERVER, ADDRESS);
    account = await stores.account(store, "A1", ADDRESS);
    const opened = await stores.open(store);
    return opened.status === "open" && opened.accounts[0]?.own === account.own && account.own !== account.mail;
  });
  if (account === undefined) return;
  const { folder, own, mail } = account;
  const db = (kind: Kind, key = kind === "own" ? own : mail): Promise<Connection> => openDatabase(opSqlite, { folder, key, kind });

  for (const kind of ["own", "mail"] as const) {
    await check(`${kind}.db opens with the settings it needs`, async () => {
      const connection = await db(kind);
      const answers: Record<string, unknown> = {};
      for (const name of ["cipher_version", "cipher_provider_version", "synchronous", "journal_mode", "temp_store", "auto_vacuum"]) {
        answers[name] = Object.values((await connection.all(`PRAGMA ${name}`))[0] ?? {})[0];
      }
      const options = await connection.all("PRAGMA compile_options");
      answers.threadsafe = options.map((row) => String(Object.values(row)[0])).find((option) => option.startsWith("THREADSAFE"));
      await connection.batch([["CREATE TABLE IF NOT EXISTS t (n INTEGER PRIMARY KEY, subject TEXT)"], ["INSERT INTO t (subject) VALUES (?)", [`${SUBJECT} ${ADDRESS}`]]]);
      await connection.close();
      if (answers.synchronous !== (kind === "own" ? 2 : 1) || answers.threadsafe !== "THREADSAFE=1") throw new Error(JSON.stringify(answers));
      return answers;
    });
  }

  await check("what was written is there after closing", async () => {
    const connection = await db("own");
    const [row] = await connection.all("SELECT subject FROM t");
    await connection.close();
    return String(row?.subject).startsWith(SUBJECT);
  });
  await check("a batch is all or nothing", async () => {
    const connection = await db("own");
    const why = await refused(() => connection.batch([["INSERT INTO t VALUES (50, 'x')"], ["INSERT INTO t VALUES (1, 'x')"]]));
    const rows = await connection.all("SELECT 1 AS one FROM t WHERE n = 50");
    await connection.close();
    if (rows.length > 0) throw new Error("half of it stayed");
    return why;
  });
  await check("another key opens nothing", () => refused(() => db("own", mail)));
  await check("no key opens nothing", () =>
    refused(async () => {
      const plain = open({ name: "own.db", location: folder });
      try {
        await plain.execute("SELECT count(*) FROM sqlite_schema");
      } finally {
        plain.close();
      }
    }),
  );
  await check("SQL loads no code", async () => {
    const raw = open({ name: "own.db", location: folder, encryptionKey: `x'${own}'` });
    try {
      const why = await refused(() => raw.execute("SELECT load_extension('libc.so')"));
      // A file that it could not load would be another answer, with the same code.
      if (!why.includes("not authorized")) throw new Error(why);
      return why;
    } finally {
      raw.close();
    }
  });
  await check("nor does the library", async () => {
    const raw = open({ name: "own.db", location: folder, encryptionKey: `x'${own}'` });
    try {
      return await refused(() => {
        raw.loadExtension("libsqlite.so");
        return Promise.resolve();
      });
    } finally {
      raw.close();
    }
  });
  await check("a search with an error does not repeat its words", async () => {
    const connection = await db("own");
    await connection.batch([["CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5 (content)"]]);
    let said = "";
    await connection.all("SELECT * FROM words WHERE words MATCH ?", [`"${SUBJECT}`]).catch((error: unknown) => {
      said = `${String(error)} ${JSON.stringify(error)}`;
    });
    await connection.close();
    return said !== "" && !said.includes(SUBJECT.slice(0, 9)) ? said : false;
  });
  await check("no room is told from anything else", async () => {
    const connection = await db("mail");
    const [pages] = await connection.all("PRAGMA page_count");
    await connection.all(`PRAGMA max_page_count = ${Number(pages?.page_count) + 2}`);
    const why = await refused(() => connection.batch([["INSERT INTO t (subject) VALUES (zeroblob(100000))"]]));
    await connection.close();
    if (!why.startsWith("full")) throw new Error(why);
    return why;
  });
  await check("interrupting leaves nothing done", async () => {
    const connection = await db("mail");
    const long = refused(() =>
      connection.batch([["INSERT INTO t (n, subject) VALUES (900, 'x')"], ["INSERT INTO t (subject) WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 20000000) SELECT max(x) FROM c"]]),
    );
    setTimeout(() => {
      connection.interrupt();
    }, 200);
    const why = await long;
    const rows = await connection.all("SELECT 1 AS one FROM t WHERE n = 900");
    await connection.close();
    return rows.length === 0 ? why : false;
  });
  await check("an order takes the databases with it, open or not", async () => {
    const other = `${store}x`;
    await stores.create(other, SERVER, "somebody.else@example.com");
    const theirs = await stores.account(other, "A1", "somebody.else@example.com");
    const connection = await openDatabase(opSqlite, { folder: theirs.folder, key: theirs.own, kind: "own" });
    await connection.batch([["CREATE TABLE t (a)"], ["INSERT INTO t VALUES (1)"]]);
    const { stores: names, asides } = await stores.targets(other, SERVER, "somebody.else@example.com", []);
    const order = await stores.order("wipe", names, asides, null, null);
    const gone = await stores.carryOut(names, asides);
    await connection.close().catch(() => undefined);
    return gone && (await stores.finish(order)) && !(await stores.stores()).includes(other) && (await stores.stores()).includes(store);
  });
  // Left open and in use, for whoever looks at the files from outside.
  const open1 = await db("own");
  await open1.batch([["INSERT INTO t (subject) VALUES (?)", [`${SUBJECT} ${ADDRESS}`]]]);
}

run()
  .catch((error: unknown) => {
    failed += 1;
    say(`FAIL ${String(error)}`);
  })
  .finally(() => {
    say(`done ${failed}`);
  });
