import bench from "../modules/bench";
import { ENGINES, type Command, type Connection, type Engine, type Row } from "./engines";
import {
  COUNT_CONVOS, COUNTS, FORGET_CONVOS, INSERT_BODIES, INSERT_MESSAGE, INSERT_PAGE, INSERT_WORDS, LIST, LIST_GROUPED, MEMBERS,
  message, rowOf, SCHEMA, SEARCH, SEARCH_RANKED, wordsOf, type Message,
} from "./mail";

export type Say = (line: string) => void;
type Results = Record<string, unknown>;

const now = (): number => performance.now();
const round = (value: number): number => Math.round(value * 10) / 10;
const LAST = Number.MAX_SAFE_INTEGER;
const PAGE = 500;

async function timed<T>(work: () => Promise<T>): Promise<readonly [ms: number, value: T]> {
  const start = now();
  const value = await work();
  return [round(now() - start), value];
}

function spread(values: readonly number[]): Results {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (part: number): number => round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] ?? 0);
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: round(sorted[sorted.length - 1] ?? 0) };
}

/** A page of the list, whole: the conversations and who is in them. */
async function listPage(db: Connection, before: number): Promise<Row[]> {
  const rows = await db.all(LIST, [1, before]);
  await db.all(MEMBERS, [JSON.stringify(rows.map((row) => row.thread ?? null))]);
  return rows;
}

function scrollNow(db: Connection, pages: number): Results {
  const times: number[] = [];
  let before = LAST;
  for (let i = 0; i < pages; i += 1) {
    const start = now();
    const rows = db.allNow(LIST, [1, before]);
    db.allNow(MEMBERS, [JSON.stringify(rows.map((row) => row.thread ?? null))]);
    times.push(now() - start);
    const last = rows[rows.length - 1]?.latest;
    if (typeof last !== "number") break;
    before = last;
  }
  return spread(times);
}

/** The longest that the JavaScript thread, where the screens live, did not answer. */
function watchThread(): () => Results {
  let last = now();
  const gaps: number[] = [];
  const timer = setInterval(() => {
    const next = now();
    gaps.push(next - last);
    last = next;
  }, 4);
  return () => {
    clearInterval(timer);
    gaps.push(now() - last);
    return { longestMs: round(Math.max(...gaps)), over50: gaps.filter((gap) => gap > 50).length, over100: gaps.filter((gap) => gap > 100).length };
  };
}

const sizeOf = (engine: Engine): Results => {
  const mine = Object.entries(bench.files()).filter(([path]) => path.startsWith(`${engine.folder}/`));
  return Object.fromEntries(mine.map(([path, size]) => [path.slice(engine.folder.length + 1), round(size / 1048576)]));
};

const threadsOf = (page: readonly Message[]): string => JSON.stringify([...new Set(page.map((m) => m.thread))]);
const refresh = (threads: string): Command[] => [[FORGET_CONVOS, [threads]], [COUNT_CONVOS, [threads]]];

/** The whole mailbox arriving, in pages as the server gives them. */
async function fill(engine: Engine, key: string, total: number, bodies: number, say: Say): Promise<Results> {
  const db = await engine.open(key);
  await db.batch(SCHEMA.map((sql) => [sql] as const));
  const parts = { message: 0, convo: 0, body: 0, words: 0 };
  const pages: number[] = [];
  const stop = watchThread();
  let made = 0;
  for (let from = 0; from < total; from += PAGE) {
    const start = now();
    const page = Array.from({ length: Math.min(PAGE, total - from) }, (_, i) => message(from + i, total, bodies));
    const rows = JSON.stringify(page.map(rowOf));
    const found = JSON.stringify(page.map(wordsOf));
    const written = page.filter((m) => m.text !== undefined);
    made += now() - start;
    const step = async (name: keyof typeof parts, commands: readonly Command[]): Promise<number> => {
      const [ms] = await timed(() => db.batch(commands));
      parts[name] += ms;
      return ms;
    };
    let ms = await step("message", [[INSERT_PAGE, [rows]]]);
    ms += await step("convo", refresh(threadsOf(page)));
    if (written.length > 0) ms += await step("body", [[INSERT_BODIES, [JSON.stringify(written.map((m) => [m.pk, m.html ?? "", m.text ?? ""]))]]]);
    ms += await step("words", [[INSERT_WORDS, [found]]]);
    pages.push(ms);
    if ((from / PAGE) % 20 === 0) say(`${engine.name}: ${from + page.length} of ${total}`);
    // The screens get their turn, as they would.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const thread = stop();
  const memory = bench.memory();
  await db.close();
  return {
    totalMs: round(Object.values(parts).reduce((a, b) => a + b, 0)),
    partsMs: Object.fromEntries(Object.entries(parts).map(([name, ms]) => [name, round(ms)])),
    pageOf500Ms: spread(pages),
    makingTheMailMs: round(made),
    threadWithTheMakingOfTheMail: thread,
    memory,
    filesMb: sizeOf(engine),
  };
}

/** What a person waits for on opening the app. */
async function firstScreen(engine: Engine, key: string): Promise<{ db: Connection; result: Results }> {
  const start = now();
  const [openMs, db] = await timed(() => engine.open(key));
  const [listMs, rows] = await timed(() => listPage(db, LAST));
  const [countsMs] = await timed(() => db.all(COUNTS));
  return { db, result: { openMs, listMs, countsMs, totalMs: round(now() - start), rows: rows.length } };
}

async function scroll(db: Connection, pages: number): Promise<Results> {
  const times: number[] = [];
  let before = LAST;
  for (let i = 0; i < pages; i += 1) {
    const [ms, rows] = await timed(() => listPage(db, before));
    times.push(ms);
    const last = rows[rows.length - 1]?.latest;
    if (typeof last !== "number") break;
    before = last;
  }
  return spread(times);
}

async function delta(engine: Engine, key: string, reader: Connection, total: number): Promise<Results> {
  const writer = await engine.open(key);
  const writes: number[] = [];
  const reads: number[] = [];
  let writing = true;
  const stop = watchThread();
  const reading = (async () => {
    let before = LAST;
    while (writing) {
      const [ms, rows] = await timed(() => listPage(reader, before));
      reads.push(ms);
      const last = rows[rows.length - 1]?.latest;
      before = typeof last === "number" ? last : LAST;
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
  })();
  for (let turn = 0; turn < 20; turn += 1) {
    const fresh = Array.from({ length: 30 }, (_, i) => message(total + turn * 30 + i, total, total));
    const seen = Array.from({ length: 60 }, (_, i) => message(total - 1 - ((turn * 977 + i * 131) % (total - 100)), total, 0));
    const gone = Array.from({ length: 10 }, (_, i) => message(total - 1 - ((turn * 1409 + i * 313) % (total - 100)), total, 0));
    const goneKeys = JSON.stringify(gone.map((m) => m.pk));
    const [ms] = await timed(() =>
      writer.batch([
        [INSERT_PAGE.replace("INSERT INTO", "INSERT OR REPLACE INTO"), [JSON.stringify(fresh.map(rowOf))]],
        ["UPDATE message SET flags = flags | 1 WHERE pk IN (SELECT value FROM json_each(?))", [JSON.stringify(seen.map((m) => m.pk))]],
        ["DELETE FROM message WHERE pk IN (SELECT value FROM json_each(?))", [goneKeys]],
        ["DELETE FROM words WHERE rowid IN (SELECT value FROM json_each(?))", [goneKeys]],
        [INSERT_WORDS.replace("INSERT INTO", "INSERT OR REPLACE INTO"), [JSON.stringify(fresh.map(wordsOf))]],
        ...refresh(threadsOf([...fresh, ...seen, ...gone])),
      ]),
    );
    writes.push(ms);
  }
  writing = false;
  await reading;
  const thread = stop();
  await writer.close();
  return { batchOf100Ms: spread(writes), listMeanwhileMs: spread(reads), thread };
}

const QUERIES: readonly (readonly [string, string])[] = [
  ["one word, with its accent", '"reunión"'],
  ["the same, without it", '"reunion"'],
  ["the same, in capitals", '"REUNIÓN"'],
  ["ñ and ü", '"vergüenza" "año"'],
  ["beginning of a word", '"factu" *'],
  ["two letters", '"re" *'],
  ["three words", '"factura" "presupuesto" "miércoles"'],
  ["a person", 'people : "núñez"'],
  ["an address", '"lucia.nunez@example.com"'],
  ["in almost every message", '"de"'],
  ["a rare word", '"canicubez"'],
];

async function search(db: Connection): Promise<Results> {
  const found: Results = {};
  for (const [name, query] of QUERIES) {
    const times: number[] = [];
    let hits = 0;
    let first: unknown;
    for (let i = 0; i < 7; i += 1) {
      const [ms, rows] = await timed(() => db.all(SEARCH, [query]));
      times.push(ms);
      hits = rows.length;
      first = rows[0]?.id;
    }
    const all = (await db.all("SELECT count(*) AS n FROM words WHERE words MATCH ?", [query]))[0]?.n;
    found[name] = { firstMs: times[0], ...spread(times.slice(1)), hits, of: all, first };
  }
  const [rankedMs] = await timed(() => db.all(SEARCH_RANKED, ['"de"']));
  found["in almost every message, by relevance"] = { firstMs: rankedMs };
  return found;
}

/** What each library says when something is wrong, because the app has to tell one from another. */
async function troubles(engine: Engine, key: string): Promise<Results> {
  const said = async (work: () => Promise<unknown>): Promise<unknown> => {
    try {
      const value = await work();
      return { ok: value ?? true };
    } catch (error) {
      const { message: text, code, extendedCode } = error as Error & { code?: unknown; extendedCode?: unknown };
      return { code, extendedCode, message: text.slice(0, 200) };
    }
  };
  const results: Results = {};
  const folder = engine.folder;
  const clean = (): void => { for (const end of ["", "-wal", "-shm"]) bench.erase(`${folder}/small.db${end}`); };
  clean();
  let db = await engine.open(key, "small.db");
  await db.batch([["CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)"], ["INSERT INTO t SELECT value, printf('%0500d', value) FROM (WITH RECURSIVE c(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM c WHERE value < 2000) SELECT value FROM c)"]]);
  results.version = await db.all("SELECT sqlite_version() AS sqlite");
  results.cipher = await said(async () => (await db.all("PRAGMA cipher_version"))[0]);
  results.provider = await said(async () => (await db.all("PRAGMA cipher_provider_version"))[0]);
  results.integrity = await said(async () => (await db.all("PRAGMA integrity_check"))[0]);

  const [{ page_count: count } = {}] = await db.all("PRAGMA page_count");
  await db.all(`PRAGMA max_page_count = ${Number(count) + 4}`);
  results.full = await said(() => db.batch([["INSERT INTO t (b) SELECT b FROM t"]]));
  results.afterFull = await said(async () => (await db.all("SELECT count(*) AS n FROM t"))[0]);
  await db.all("PRAGMA wal_checkpoint(TRUNCATE)");
  await db.close();

  const other = "x'" + "0123456789abcdef".repeat(4) + "'";
  results.wrongKey = await said(async () => {
    const wrong = await engine.open(other, "small.db");
    try {
      return await wrong.all("SELECT count(*) AS n FROM t");
    } finally {
      await wrong.close();
    }
  });
  bench.damage(`${folder}/small.db`, 4096 * 40 + 100, 64);
  results.damaged = await said(async () => {
    const hurt = await engine.open(key, "small.db");
    try {
      return (await hurt.all("SELECT sum(length(b)) AS n FROM t"))[0];
    } finally {
      await hurt.close();
    }
  });
  clean();

  if (engine.name !== "op-plain") {
    db = await engine.open("a pass phrase, stretched 256,000 times", "small.db");
    await db.batch([["CREATE TABLE t (a)"]]);
    await db.close();
    const [ms, again] = await timed(() => engine.open("a pass phrase, stretched 256,000 times", "small.db"));
    await again.close();
    results.openWithPassPhraseMs = ms;
    clean();
  }
  results.left = Object.keys(bench.files()).filter((path) => path.startsWith(`${folder}/small`));
  return results;
}

const file = (total: number): string => `results-${total}.json`;

/** What a new process finds: the only true cold start. Undefined when there is nothing yet. */
export async function coldStart(total: number, say: Say): Promise<Results | undefined> {
  const before = bench.read(file(total));
  if (before === null) return undefined;
  const results = JSON.parse(before) as Results;
  const { ms: keyMs, hex } = bench.key();
  const cold: Results = { fromProcessStartMs: round(bench.sinceStart()), keyMs: round(keyMs) };
  // Another library first each time: whoever goes first also warms the phone.
  const turn = Number(results.starts ?? 0);
  results.starts = turn + 1;
  for (let i = 0; i < ENGINES.length; i += 1) {
    const engine = ENGINES[(turn + i) % ENGINES.length];
    if (engine === undefined || bench.files()[`${engine.folder}/mail.db`] === undefined) continue;
    const { db, result } = await firstScreen(engine, `x'${hex}'`);
    await db.close();
    cold[engine.name] = result;
    say(`${engine.name}: open ${result.openMs} ms, first list ${result.listMs} ms`);
  }
  results.cold = [...((results.cold as Results[] | undefined) ?? []), cold];
  finish(total, results);
  return results;
}

function finish(total: number, results: Results): void {
  const text = JSON.stringify(results);
  bench.write(file(total), text);
  bench.log(`RESULT ${text}`);
}

/**
 * `only`: one library, in a process of its own. Without it, all of them, after a
 * short run of each that is thrown away: whoever goes first finds the engines of
 * the phone cold.
 */
export async function run(total: number, say: Say, only?: Engine): Promise<Results> {
  const bodies = Math.floor(total / 10);
  const { ms, hex } = bench.key();
  const key = `x'${hex}'`;
  for (const engine of only === undefined ? ENGINES : [only]) {
    say(`${engine.name}: warming up`);
    bench.erase(engine.folder);
    await fill(engine, key, 2000, 200, () => undefined);
    const warm = await engine.open(key);
    await scroll(warm, 40);
    await search(warm);
    await warm.close();
  }
  const kept = only === undefined ? {} : (JSON.parse(bench.read(file(total)) ?? "{}") as Results);
  const results: Results = { ...kept, version: 2, total, bodies, phone: bench.info(), hermes: "HermesInternal" in globalThis, keyMs: round(ms), idle: bench.memory() };
  for (const engine of only === undefined ? ENGINES : [only]) {
    bench.erase(engine.folder);
    const part: Results = {};
    results[engine.name] = part;
    say(`${engine.name}: troubles`);
    part.troubles = await troubles(engine, key);
    part.fill = await fill(engine, key, total, bodies, say);
    say(`${engine.name}: first screen`);
    const { db, result } = await firstScreen(engine, key);
    part.reopened = result;
    say(`${engine.name}: scrolling`);
    part.scroll = await scroll(db, 200);
    part.scrollBlocking = scrollNow(db, 100);
    const [groupedMs] = await timed(() => db.all(LIST_GROUPED, [1, LAST]));
    part.listWithoutConversations = groupedMs;
    say(`${engine.name}: changes while reading`);
    part.delta = await delta(engine, key, db, total);
    say(`${engine.name}: searching`);
    part.search = await search(db);
    part.memory = bench.memory();
    const [checkpointMs] = await timed(() => db.all("PRAGMA wal_checkpoint(TRUNCATE)"));
    part.checkpointMs = checkpointMs;
    part.filesMb = sizeOf(engine);

    say(`${engine.name}: one row at a time`);
    const more = Array.from({ length: 2000 }, (_, i) => rowOf(message(total * 2 + i, total, 0)));
    const stop = watchThread();
    const [manyMs] = await timed(() => db.many(INSERT_MESSAGE, more));
    part.rows2000OneByOne = { ms: manyMs, thread: stop() };
    const more2 = Array.from({ length: 2000 }, (_, i) => rowOf(message(total * 3 + i, total, 0)));
    const stop2 = watchThread();
    const [pageMs] = await timed(() => db.batch([[INSERT_PAGE, [JSON.stringify(more2)]]]));
    part.rows2000InOneParameter = { ms: pageMs, thread: stop2() };
    const keys = JSON.stringify([...more, ...more2].map((row) => row[0] ?? null));
    await db.batch([["DELETE FROM message WHERE pk IN (SELECT value FROM json_each(?))", [keys]]]);
    await db.close();
    finish(total, results);
  }
  return results;
}

/**
 * The system closing the app in the middle of a change. `start` never comes
 * back; `check` says what the next process finds.
 */
export async function killedWhileWriting(engine: Engine): Promise<void> {
  const key = `x'${bench.key().hex}'`;
  const db = await engine.open(key, "killed.db");
  await db.batch([["CREATE TABLE IF NOT EXISTS t (turn INTEGER, n INTEGER, b TEXT)"]]);
  const [{ turn } = {}] = await db.all("SELECT coalesce(max(turn), 0) AS turn FROM t");
  setTimeout(() => { bench.kill(); }, 150 + Math.random() * 400);
  for (let i = Number(turn) + 1; ; i += 1) {
    await db.batch(Array.from({ length: 50 }, (_, n) => ["INSERT INTO t VALUES (?, ?, ?)", [i, n, "a".repeat(400)]] as const));
  }
}

export async function checkKilled(engine: Engine): Promise<Results> {
  const db = await engine.open(`x'${bench.key().hex}'`, "killed.db");
  const [half] = await db.all("SELECT count(*) AS n FROM (SELECT turn FROM t GROUP BY turn HAVING count(*) <> 50)");
  const [turns] = await db.all("SELECT count(DISTINCT turn) AS n FROM t");
  const [integrity] = await db.all("PRAGMA integrity_check");
  await db.close();
  return { halfTurns: half?.n, turns: turns?.n, ...integrity };
}
