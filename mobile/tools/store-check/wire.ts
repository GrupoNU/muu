import { open } from "@op-engineering/op-sqlite";

import { nativeStores } from "../../modules/muu-store";
import { nativeWrite } from "../../modules/muu-write";
import type { LocalDraft } from "../../src/compose/draft";
import { DraftFiles } from "../../src/compose/draftFiles";
import { OwnDrafts } from "../../src/compose/ownDrafts";
import { newMessage } from "../../src/compose/quote";
import { openDatabase, StoreError, type Connection, type Kind } from "../../src/store/db";
import { opSqlite } from "../../src/store/opSqlite";
import { Keeper, type Owner } from "../../src/store/keeper";
import type { AccountStore, Stores } from "../../src/store/stores";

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

/** What somebody writes, over the real folders, keys, databases and files. */
async function writingCheck(stores: Stores): Promise<void> {
  const native = nativeWrite;
  if (native === undefined) throw new Error("There is no muu-write in this build");
  const id = `writer${Date.now().toString(36)}`;
  const address = "writer@example.com";
  let owners: Owner[] = [{ id, server: SERVER, address, ended: false, canHear: true, accounts: [{ id: "A1", address }] }];
  let now = Date.now();
  let own: OwnDrafts;
  let keeper: Keeper;
  let shown = new Map<string, LocalDraft>();
  const start = async (): Promise<void> => {
    shown = new Map();
    keeper = new Keeper({
      stores,
      driver: opSqlite,
      random: () => `w${Math.random().toString(36).slice(2)}`,
      now: () => now,
      owners: () => owners,
      remember: (of, change) => {
        owners = owners.map((one) => (one.id === of ? { ...one, ...change } : one));
        return Promise.resolve();
      },
    });
    own = new OwnDrafts({
      keeper,
      old: new DraftFiles(native),
      now: () => now,
      writer: (of) => {
        const found = owners.find((one) => one.id === of);
        return found === undefined ? undefined : { server: SERVER, store: found.store, accounts: ["A1"], formerly: [], asDrafts: [] };
      },
      areDrafts: () => Promise.resolve(),
      former: () => undefined,
    });
    own.subscribe((event) => {
      if (event.kind === "opened") for (const draft of event.drafts) shown.set(draft.id, draft);
      else shown.clear();
    });
    await keeper.entered(id);
    await own.load([id]);
  };
  const account = { server: SERVER, signInId: id, accountId: "A1" };
  const old = new DraftFiles(native);
  const { draft } = newMessage({ account, id: "d1", now, newId: () => "x", identities: [], ownAddresses: [], signature: undefined });
  const copy = old.copyPath({ account, id: "d1" }, "f1");
  await check("sealed drafts move to the database, with their file, and leave nothing", async () => {
    await native.seal(copy, `${SUBJECT} file`);
    const size = await native.size(copy);
    await old.saveQuote({ account, id: "d1" }, { html: SUBJECT, text: SUBJECT });
    await old.save({ ...draft, subject: SUBJECT, quoted: true, edits: 1, files: [{ id: "f1", name: "a.txt", type: "text/plain", size, copy }] });
    await old.setSignature(id, "A1", ADDRESS);
    await start();
    const moved = shown.get("d1");
    const path = moved?.files[0]?.copy ?? "";
    const signature = (await own.settings(id)).signatures.A1;
    if (moved?.subject !== SUBJECT || signature !== ADDRESS || (await own.quote(moved))?.text !== SUBJECT) return false;
    return path.startsWith("mail/") && (await native.size(path)) === size && !(await native.list("")).includes(id);
  });
  await check("a save is there for the next process", async () => {
    await own.save({ ...draft, id: "d2", subject: `${SUBJECT} 2`, edits: 1 });
    await keeper.ended(id);
    await start();
    return [...shown.keys()].sort().join() === "d1,d2";
  });
  await check("no path leaves the folder of the files", async () => {
    const folder = (shown.get("d1")?.files[0]?.copy ?? "").replace(/outgoing.*/, "outgoing");
    const answers = await Promise.all(
      [`${folder}/../own.db`, `${folder}/../../keys`, `${folder.replace("/outgoing", "")}/own.db`].map((path) => native.size(path).catch(() => -1)),
    );
    return answers.every((size) => size === -1);
  });
  await check("set aside and listed again, the writing comes back with its file", async () => {
    await keeper.listed(id, []);
    now += 61_000;
    await keeper.listed(id, []);
    if (shown.size > 0 || (await stores.asides()).length !== 1) return false;
    await keeper.listed(id, [{ id: "A1", address }]);
    for (let waited = 0; waited < 20_000 && shown.size < 2; waited += 200) await new Promise((resolve) => setTimeout(resolve, 200));
    const path = shown.get("d1")?.files[0]?.copy ?? "";
    for (let waited = 0; waited < 10_000 && (await stores.asides()).length > 0; waited += 200) await new Promise((resolve) => setTimeout(resolve, 200));
    return shown.size === 2 && (await native.size(path)) > 0 && (await stores.asides()).length === 0;
  });
  await check("an order leaves nothing, and neither a save nor a file that come late bring it back", async () => {
    const [owner] = owners;
    const path = shown.get("d1")?.files[0]?.copy ?? "";
    if (owner === undefined) return false;
    await native.seal("late/a", "x");
    const erasure = await keeper.order(owner, "removed");
    if (!(await keeper.carryOut(erasure))) return false;
    await keeper.finish(erasure);
    owners = [];
    const save = await refused(() => own.save({ ...draft, id: "d3", edits: 1 }));
    const file = await refused(() => native.move("late/a", path));
    await native.erase("late");
    const names = await stores.stores();
    return names.includes(owner.store ?? "?") ? false : `${save} / ${file.slice(0, 60)}`;
  });
}

async function run(): Promise<void> {
  const stores = nativeStores;
  if (stores === undefined) throw new Error("There are no stores in this build");
  // The app's own keeper puts away whatever has no record, and what is made here has none:
  // this waits until it did, with an empty store.
  await check("the app opens its stores on starting, and takes away an empty one of nobody", async () => {
    const probe = `probe${Date.now().toString(36)}`;
    await stores.create(probe, SERVER, ADDRESS);
    for (let waited = 0; waited < 90_000; waited += 500) {
      if (!(await stores.stores()).includes(probe)) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return false;
  });
  await writingCheck(stores);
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
  await check("another key opens nothing, and it is known why", async () => (await refused(() => db("own", mail))) === "damaged 26");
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
