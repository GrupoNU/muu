/**
 * A database of the phone, as this app uses one: four calls, and none of them makes the
 * JavaScript thread wait. The library behind it is in opSqlite.ts and nowhere else
 * (docs/specs/L2-mobile-store.md §3.3); the tests have Node's own.
 */

export type Value = string | number | null;
export type Row = Readonly<Record<string, Value>>;
export type Command = readonly [sql: string, params?: readonly Value[]];

export interface Connection {
  all(sql: string, params?: readonly Value[]): Promise<readonly Row[]>;
  /** All of them or none, in one transaction. */
  batch(commands: readonly Command[]): Promise<void>;
  /** Cuts what it is doing now, which rejects and leaves nothing done. */
  interrupt(): void;
  close(): Promise<void>;
}

/** Opens a file, that may not be there yet, with a raw key of 64 hexadecimal digits. */
export interface Driver {
  (folder: string, file: string, key: string): Promise<Connection>;
  /** Whose encryption SQLCipher has to say that it uses, where a build could have another. */
  readonly provider?: string;
}

/** What went wrong, as somebody has to act on it. */
export type Trouble =
  /** There is no room. The transaction left nothing, and the database goes on working. */
  | "full"
  /** What was read is not what was written: a damaged page, or another key. */
  | "damaged"
  | "busy"
  /** The build has no encryption, or a setting that has to be there is not. */
  | "unsafe"
  /** A newer version of the app wrote it. This one neither reads nor touches it. */
  | "newer"
  /** It is not to be opened now: its session ended, or nobody confirmed it for too long. */
  | "closed"
  /** The copy was damaged again and again: it is not filled any more until somebody asks for it. */
  | "failing"
  /** Anything else. Nobody knows, so nothing is erased nor moved. */
  | "unknown";

/** Without the library's words: they may repeat what was searched for, or name a file. */
export class StoreError extends Error {
  constructor(
    readonly trouble: Trouble,
    /** SQLite's extended result code, when there is one. */
    readonly code?: number,
  ) {
    super(`The store failed: ${trouble}${code === undefined ? "" : ` (${code})`}`);
    this.name = "StoreError";
  }
}

const TROUBLES: Readonly<Record<number, Trouble>> = { 5: "busy", 6: "busy", 11: "damaged", 13: "full", 26: "damaged" };

export function storeError(error: unknown): StoreError {
  if (error instanceof StoreError) return error;
  const { code, extendedCode } = (typeof error === "object" && error !== null ? error : {}) as { readonly code?: unknown; readonly extendedCode?: unknown };
  const said = typeof extendedCode === "number" ? extendedCode : code;
  if (typeof said !== "number") return new StoreError("unknown");
  // The low eight bits are the primary code, whatever the rest says.
  return new StoreError(TROUBLES[said & 0xff] ?? "unknown", said);
}

/**
 * The two databases of an account. `mail` is a copy, that can be downloaded again. `own`
 * is what exists only here: when it says that something is stored, it is on the disk.
 */
export type Kind = "mail" | "own";

const FULL = 2;
const NORMAL = 1;
const MEMORY = 2;
const INCREMENTAL = 2;
const ON = 1;

/** Settings, and what they have to answer afterwards. What a library compiles in is not taken for granted. */
function settings(kind: Kind, small: boolean): readonly (readonly [name: string, value: string, answer: Value | undefined])[] {
  const cache = kind === "own" ? 512 : small ? 2048 : 4096;
  return [
    // SQLCipher 5 has another format. This is the one that is on people's phones.
    ["cipher_compatibility", "4", undefined],
    // It only takes before there is a table.
    ["auto_vacuum", "INCREMENTAL", INCREMENTAL],
    ["journal_mode", "WAL", "wal"],
    // With NORMAL, a power cut takes back the last commits. For a copy it is the same.
    // For a message that was sent, the phone would go back to not knowing it.
    ["synchronous", kind === "own" ? "FULL" : "NORMAL", kind === "own" ? FULL : NORMAL],
    // On iOS the disk says that it wrote, and did not yet. Nothing else has another way to ask.
    ["fullfsync", kind === "own" ? "ON" : "OFF", kind === "own" ? ON : 0],
    // Temporary files are not encrypted.
    ["temp_store", "MEMORY", MEMORY],
    // What is erased is written over, and does not wait in a free page for somebody with the key.
    ["secure_delete", "ON", ON],
    ["cache_size", `-${cache}`, -cache],
    ["busy_timeout", "5000", undefined],
    ["journal_size_limit", "4194304", undefined],
  ];
}

/**
 * Opens one of them, with its settings seen and not supposed. Rejects with a StoreError.
 * "damaged" is said only after finding it twice, the second time from the beginning.
 */
export async function openDatabase(
  driver: Driver,
  { folder, key, kind, small = false }: { readonly folder: string; readonly key: string; readonly kind: Kind; readonly small?: boolean },
): Promise<Connection> {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new StoreError("unsafe");
  const open = (): Promise<Connection> => openOnce(driver, folder, key, kind, small);
  try {
    return await open();
  } catch (error) {
    if (storeError(error).trouble !== "damaged") throw storeError(error);
    return await open();
  }
}

async function openOnce(driver: Driver, folder: string, key: string, kind: Kind, small: boolean): Promise<Connection> {
  let connection: Connection | undefined;
  try {
    connection = await driver(folder, `${kind}.db`, key);
    // Before anything is written: without SQLCipher a key is ignored, and not a word said.
    if (typeof (await ask(connection, "cipher_version")) !== "string") throw new StoreError("unsafe");
    if (driver.provider !== undefined && (await ask(connection, "cipher_provider")) !== driver.provider) throw new StoreError("unsafe");
    // Searches and writing come from more than one thread, and anything else corrupts memory.
    const compiled = await connection.all("PRAGMA compile_options");
    if (!compiled.some((row) => Object.values(row)[0] === "THREADSAFE=1")) throw new StoreError("unsafe");
    await set(connection, settings(kind, small));
    // The first page, that says whether the key is the one.
    await connection.all("SELECT count(*) AS n FROM sqlite_schema");
    // After it: with a page that does not open, the answer to this is about the page.
    if (!(await loadsNoCode(connection))) throw new StoreError("unsafe");
    return guarded(connection);
  } catch (error) {
    await connection?.close().catch(() => undefined);
    throw storeError(error);
  }
}

/**
 * All of them are asked for at once, and the connection does them in that order, on its one
 * thread. Each answer that is waited for costs a turn of the thread of the screen, that is busy
 * with the first screen while this goes on. Nothing else is asked until all of them are right.
 */
async function set(connection: Connection, all: ReturnType<typeof settings>): Promise<void> {
  const asked = all.flatMap(([name, value, answer]) => [
    connection.all(`PRAGMA ${name} = ${value}`).then(() => true),
    ...(answer === undefined ? [] : [ask(connection, name).then((said) => said === answer)]),
  ]);
  const answers = await Promise.allSettled(asked);
  for (const answer of answers) {
    // The first that failed is the one that says why.
    if (answer.status === "rejected") throw answer.reason;
    if (!answer.value) throw new StoreError("unsafe");
  }
}

/** Without tools/patch-native.mjs the library lets any SQL load a file of code. Seen here, no build gets around it. */
const loadsNoCode = (connection: Connection): Promise<boolean> =>
  connection.all("SELECT load_extension('none')").then(
    () => false,
    (error: unknown) => error instanceof Error && error.message.includes("not authorized"),
  );

async function ask(connection: Connection, pragma: string): Promise<Value | undefined> {
  const [row] = await connection.all(`PRAGMA ${pragma}`);
  return row === undefined ? undefined : Object.values(row)[0];
}

/** What leaves it when it fails is a StoreError, and never the library's. */
function guarded(connection: Connection): Connection {
  const said = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      throw storeError(error);
    }
  };
  return {
    all: (sql, params) => said(connection.all(sql, params)),
    batch: (commands) => said(connection.batch(commands)),
    interrupt: () => {
      connection.interrupt();
    },
    close: () => said(connection.close()),
  };
}
