import type { JmapClient } from "@muu/core/api/jmap";
import type { Email, EmailBodyPart, Mailbox } from "@muu/core/mail/types";
import { open } from "@op-engineering/op-sqlite";

import { nativeMail } from "../../modules/muu-mail";
import { nativeStores } from "../../modules/muu-store";
import { nativeWrite } from "../../modules/muu-write";
import type { LocalDraft } from "../../src/compose/draft";
import { DraftFiles } from "../../src/compose/draftFiles";
import { OwnDrafts } from "../../src/compose/ownDrafts";
import { newMessage } from "../../src/compose/quote";
import { download, type PartSource } from "../../src/reader/files";
import { openDatabase, StoreError, type Connection, type Kind } from "../../src/store/db";
import { opSqlite } from "../../src/store/opSqlite";
import { openCopy } from "../../src/store/copy";
import { BLOCK, KeptFiles, type SealedFiles } from "../../src/store/files";
import { MailRows, prepareMail } from "../../src/store/mail";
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
        return found === undefined ? undefined : { server: SERVER, store: found.store, accounts: ["A1"], formerly: [], asDrafts: [], isAgain: false };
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
    const began = Date.now();
    await start();
    const opened = Date.now() - began;
    // The app does not wait for them longer than it has to: they come when they do.
    for (let waited = 0; waited < 60_000 && !shown.has("d1"); waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    const took = Date.now() - began;
    const moved = shown.get("d1");
    const path = moved?.files[0]?.copy ?? "";
    const signature = (await own.settings(id)).signatures.A1;
    const parts = {
      subject: moved?.subject === SUBJECT,
      signature: signature === ADDRESS,
      quote: moved !== undefined && (await own.quote(moved))?.text === SUBJECT,
      file: path.startsWith("mail/") && (await native.size(path)) === size,
      nothingLeft: !(await native.list("")).includes(id),
    };
    if (Object.values(parts).includes(false)) throw new Error(JSON.stringify({ ...parts, opened, took }));
    return { opened, took };
  });
  await check("a save is there for the next process", async () => {
    await own.save({ ...draft, id: "d2", subject: `${SUBJECT} 2`, edits: 1 });
    await keeper.ended(id);
    await start();
    return [...shown.keys()].sort().join() === "d1,d2";
  });
  await check("the copy of the mail: written, walked and searched for, with 5,000 messages", async () => {
    const rows = await openCopy(keeper, id, "A1");
    const began = Date.now();
    for (let first = 0; first < 5_000; first += 500) {
      await rows.write({
        emails: Array.from({ length: 500 }, (_, k): Email => {
          const n = first + k;
          return {
            id: `m${n}`, threadId: `t${Math.floor(n / 2)}`, mailboxIds: { [n % 5 === 0 ? "trash" : "inbox"]: true },
            keywords: { $seen: n % 3 > 0, ...(n % 100 === 1 ? { $flagged: true } : {}) },
            receivedAt: new Date(1.7e12 + Math.floor(n / 4) * 1000).toISOString(), from: [{ name: null, email: ADDRESS }], subject: `${SUBJECT} ${n}`, preview: SUBJECT,
          };
        }),
      });
    }
    const filled = Date.now() - began;
    const seen = new Set<string>();
    const times: number[] = [];
    for (let below: Email | undefined; ; ) {
      const from = Date.now();
      const page = await rows.page({ kind: "folder", mailboxId: "inbox" }, below, 40);
      times.push(Date.now() - from);
      for (const { latest } of page) seen.add(latest.threadId ?? "");
      below = page.at(-1)?.latest;
      if (below === undefined) break;
    }
    const starred = await rows.page({ kind: "keyword", keyword: "$flagged", mailboxId: "inbox", hidden: [] }, undefined, 999);
    const all = await rows.page({ kind: "all", hidden: ["trash"] }, undefined, 40);
    await rows.write({ gone: ["m4999"], emails: [{ id: "m4998", threadId: "t2499", mailboxIds: { archive: true }, receivedAt: new Date(1.7e12 + 1249 * 1000).toISOString() }] });
    const [top] = await rows.page({ kind: "folder", mailboxId: "inbox" }, undefined, 1);
    if (seen.size !== 2_500 || starred.length !== 50 || all.length !== 40 || top?.latest.id !== "m4997") throw new Error([seen.size, starred.length, all.length, top?.latest.id].join());
    times.sort((a, b) => a - b);
    return { filled, page: times[Math.floor(times.length / 2)], slowest: times.at(-1) };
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
  // In use while somebody looks at the files from outside: a draft and a message.
  await check("what is written and what is read stay open", async () => {
    owners = [{ id: `${id}b`, server: SERVER, address, ended: false, canHear: true, accounts: [{ id: "A1", address }] }];
    await keeper.entered(`${id}b`);
    await own.save({ ...draft, account: { ...account, signInId: `${id}b` }, id: "d9", subject: SUBJECT, body: { text: `${SUBJECT} ${ADDRESS}`, spans: [] }, edits: 1 });
    await (await openCopy(keeper, `${id}b`, "A1")).write({ emails: [{ id: "m1", threadId: "t1", mailboxIds: { inbox: true }, receivedAt: "2026-12-24T12:00:00Z", from: [{ name: SUBJECT, email: ADDRESS }], subject: SUBJECT, preview: SUBJECT }] });
  });
  await sealMany();
}

/** What messages bring: sealed on the real disk, by the real bridge, and in clear only for who opens it. */
async function filesCheck(stores: Stores & SealedFiles): Promise<void> {
  const files = nativeMail;
  if (files === undefined) throw new Error("There is no muu-mail in this build");
  const make = async (name: string): Promise<{ readonly account: AccountStore; readonly rows: MailRows; readonly connection: Connection; readonly kept: KeptFiles }> => {
    await stores.create(name, SERVER, `${name}@example.com`);
    const account = await stores.account(name, "A1", `${name}@example.com`);
    const connection = await openDatabase(opSqlite, { folder: account.folder, key: account.mail, kind: "mail" });
    await prepareMail(connection);
    const rows = new MailRows(connection);
    await rows.setMailboxes([{ id: "inbox", name: "Inbox", role: "inbox" } as unknown as Mailbox]);
    await rows.write({ emails: [{ id: "m1", blobId: "b1", mailboxIds: { inbox: true }, receivedAt: new Date().toISOString(), subject: SUBJECT, preview: SUBJECT }] });
    let count = 0;
    const kept = new KeptFiles({ sealed: stores, open: () => Promise.resolve({ rows, account }), random: () => `f${(count += 1)}`, now: Date.now });
    return { account, rows, connection, kept };
  };
  const stamp = Date.now().toString(36);
  const here = await make(`files${stamp}`);
  const text = `${SUBJECT}. `.repeat(100_000);
  const bytes = Uint8Array.from(text, (char) => char.charCodeAt(0));
  const part = (blobId: string): EmailBodyPart => ({ partId: "2", blobId, size: bytes.length, name: "plan.pdf", type: "application/pdf", charset: null, disposition: "attachment", cid: null, language: null, location: null });
  const client = { download: () => Promise.resolve({ headers: new Headers(), arrayBuffer: () => Promise.resolve(bytes.buffer) }) } as unknown as JmapClient;
  const source: PartSource = { client, files, signInId: `clear${stamp}`, accountId: "A1", kept: here.kept, message: "b1" };

  await check("the phone says how much room it has, and whether it saves battery", async () => {
    const { free, saving } = await stores.conditions();
    if (!(free > 0) || typeof saving !== "boolean") throw new Error(JSON.stringify({ free, saving }));
    return { freeMB: Math.round(free / 1024 / 1024), saving };
  });
  await check("a file is sealed as it is downloaded, and comes back whole without a server", async () => {
    const began = Date.now();
    await download(part("p1"), source);
    const sealed = Date.now() - began;
    if ((await stores.sealedNames(here.account.folder)).length !== 1 || !(await files.erase(source.signInId))) return false;
    const from = Date.now();
    const path = await download(part("p1"), { ...source, client: undefined });
    const opened = Date.now() - from;
    if ((await files.use(path)) !== bytes.length) return false;
    let at = 0;
    for await (const chunk of (await here.kept.read("p1")) ?? []) {
      for (let n = 0; n < chunk.length; n += 1) if (chunk[n] !== bytes[at + n]) throw new Error(`another byte at ${at + n}`);
      at += chunk.length;
    }
    await files.erase(source.signInId);
    if (at !== bytes.length) throw new Error(`${at} of ${bytes.length}`);
    return { bytes: at, sealed, opened };
  });
  await check("another key, another name and another number open nothing", async () => {
    const { folder, own, files: key } = here.account;
    const [name = ""] = await stores.sealedNames(folder);
    const why = [
      await refused(() => stores.openBlock(folder, name, own, "p1", 0)),
      await refused(() => stores.openBlock(folder, name, key, "p2", 0)),
      await refused(() => stores.openBlock(folder, name, key, "p1", 9_999)),
      await refused(() => stores.openBlock(`${folder}/..`, name, key, "p1", 0)),
      await refused(() => stores.sealBlock(folder, name, key, "p1", 1, new Uint8Array(BLOCK), false)),
    ];
    return why.length;
  });
  await check("the text of a message is kept, and given", async () => {
    const { contents } = here.rows;
    await contents.setPolicy("1");
    const value = { value: `<p>${SUBJECT} ${ADDRESS}</p>`.repeat(5_000), isEncodingProblem: false, isTruncated: false };
    await contents.keep([{ id: "m1", blobId: "b1", bodyValues: { "1": value }, attachments: [part("p1")] }], "1", { now: Math.floor(Date.now() / 1000), used: 0, most: 50_000_000 });
    const from = Date.now();
    const found = (await contents.bodies(["b1"])).get("b1");
    const ms = Date.now() - from;
    if (found?.bodyValues?.["1"]?.value !== value.value || found.attachments?.[0]?.name !== "plan.pdf") return false;
    await contents.setPolicy("2");
    if ((await contents.bodies(["b1"])).size !== 0) return false;
    await contents.setPolicy("1");
    return { ms, chars: value.value.length };
  });
  await check("an order in the middle of a download leaves nothing, and the rest brings nothing back", async () => {
    const name = `gone${stamp}`;
    const there = await make(name);
    const keeping = await there.kept.keep("p1", "b1", bytes.length);
    await keeping?.add(bytes.slice(0, 5 * BLOCK));
    if ((await stores.sealedNames(there.account.folder)).length !== 1) return false;
    const order = await stores.order("wipe", [name], [], null, null);
    if (!(await stores.carryOut([name], [])) || !(await stores.finish(order))) return false;
    await keeping?.add(bytes.slice(5 * BLOCK));
    await keeping?.end();
    await there.connection.close().catch(() => undefined);
    return !(await stores.stores()).includes(name) && (await stores.sealedNames(there.account.folder)).length === 0;
  });
}

/** For run.mjs: what the next process finds in clear. The one that is opened may be in use by another app. */
async function leaveInClear(): Promise<void> {
  const files = nativeMail;
  if (files === undefined) return;
  for (const path of ["check/old/a.txt", "check/data/b", "check/lent/plan.txt"]) await files.write(path, new Uint8Array([72, 105]), false);
  // Whether there is an app for it or not, it was lent.
  await files.open("check/lent/plan.txt", "text/plain").catch(() => undefined);
}

/** An empty store of nobody, that the app's own keeper takes away when it has put its own in order. */
async function appIsReady(stores: Stores): Promise<boolean> {
  const probe = `probe${Date.now().toString(36)}`;
  await stores.create(probe, SERVER, ADDRESS);
  for (let waited = 0; waited < 90_000; waited += 500) {
    if (!(await stores.stores()).includes(probe)) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

const KILLED = "killed";
const MANY = 40;

/** Sealed drafts for the next starts to move, while run.mjs kills the process in the middle. */
async function sealMany(): Promise<void> {
  const native = nativeWrite;
  if (native === undefined) return;
  const old = new DraftFiles(native);
  const account = { server: SERVER, signInId: KILLED, accountId: "A1" };
  for (let n = 0; n < MANY; n += 1) {
    const id = `k${n}`;
    const copy = old.copyPath({ account, id }, "f1");
    await native.seal(copy, `file ${n}`);
    const { draft } = newMessage({ account, id, now: Date.now(), newId: () => "x", identities: [], ownAddresses: [], signature: undefined });
    await old.save({ ...draft, subject: `${SUBJECT} ${n}`, edits: 1, files: [{ id: "f1", name: "a.txt", type: "text/plain", size: await native.size(copy), copy }] });
  }
}

/**
 * One start after having been killed. This process has no record of the store, so the app's
 * keeper sets it aside each time: what was moved comes back from there, and what was not, from
 * the sealed files. Each one has to be there once, whole.
 */
async function moveMany(stores: Stores): Promise<void> {
  const native = nativeWrite;
  if (native === undefined) return;
  await appIsReady(stores);
  const address = "killed@example.com";
  let owners: Owner[] = [{ id: KILLED, server: SERVER, address, ended: false, canHear: true, accounts: [{ id: "A1", address }] }];
  const keeper = new Keeper({
    stores,
    driver: opSqlite,
    random: () => `k${Math.random().toString(36).slice(2)}`,
    now: Date.now,
    owners: () => owners,
    remember: (_id, change) => {
      owners = owners.map((one) => ({ ...one, ...change }));
      return Promise.resolve();
    },
  });
  const own = new OwnDrafts({
    keeper,
    old: new DraftFiles(native),
    now: Date.now,
    writer: () => ({ server: SERVER, store: owners[0]?.store, accounts: ["A1"], formerly: [], asDrafts: [], isAgain: false }),
    areDrafts: () => Promise.resolve(),
    former: () => undefined,
  });
  const seen: LocalDraft[] = [];
  own.subscribe((event) => {
    if (event.kind === "opened") seen.push(...event.drafts.filter(({ id }) => !seen.some((one) => one.id === id)));
  });
  say("moving");
  await keeper.entered(KILLED);
  await own.load([KILLED]);
  await keeper.listed(KILLED, [{ id: "A1", address }]);
  for (let waited = 0; waited < 60_000 && seen.length < MANY; waited += 250) await new Promise((resolve) => setTimeout(resolve, 250));
  // One that is there twice may come later.
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  await check("killed while the drafts moved, each one is there once, with its file", async () => {
    const files = await Promise.all(seen.map(({ files: [file] }) => native.size(file?.copy ?? "none/x")));
    const subjects = new Set(seen.map(({ subject }) => subject));
    const left = await native.list(KILLED);
    if (seen.length !== MANY || subjects.size !== MANY || files.some((size) => size <= 0) || left.length > 0) {
      throw new Error([seen.length, subjects.size, files.filter((size) => size <= 0).length, left.length].join());
    }
    return MANY;
  });
}

async function run(): Promise<void> {
  const stores = nativeStores;
  if (stores === undefined) throw new Error("There are no stores in this build");
  if ((await nativeWrite?.list(""))?.includes(KILLED) === true || (await stores.stores()).length > 0) {
    await moveMany(stores);
    return;
  }
  // The app's own keeper puts away whatever has no record, and what is made here has none:
  // this waits until it did, with an empty store.
  await check("the app opens its stores on starting, and takes away an empty one of nobody", () => appIsReady(stores));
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
  await filesCheck(stores);
  // Left open and in use, for whoever looks at the files from outside.
  const open1 = await db("own");
  await open1.batch([["INSERT INTO t (subject) VALUES (?)", [`${SUBJECT} ${ADDRESS}`]]]);
  await leaveInClear();
}

run()
  .catch((error: unknown) => {
    failed += 1;
    say(`FAIL ${String(error)}`);
  })
  .finally(() => {
    say(`done ${failed}`);
  });
