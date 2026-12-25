import { open as openOp, type DB } from "@op-engineering/op-sqlite";
import { openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";

import bench from "../modules/bench";

export type Value = string | number | null;
export type Row = Record<string, Value>;
export type Command = readonly [sql: string, params?: readonly Value[]];

/** One connection, the same for both libraries.  */
export interface Connection {
  all(sql: string, params?: readonly Value[]): Promise<Row[]>;
  /** The same, with the JavaScript thread waiting for it. */
  allNow(sql: string, params?: readonly Value[]): Row[];
  /** Everything or nothing. */
  batch(commands: readonly Command[]): Promise<void>;
  /** The same statement with many rows, by the way each library recommends. */
  many(sql: string, rows: readonly (readonly Value[])[]): Promise<void>;
  close(): Promise<void>;
}

export interface Engine {
  readonly name: string;
  readonly folder: string;
  open(key: string | undefined, name?: string): Promise<Connection>;
}

const SETTINGS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA temp_store = MEMORY",
  "PRAGMA cache_size = -4000",
  "PRAGMA busy_timeout = 5000",
  "PRAGMA journal_size_limit = 4194304",
];

function throughOp(db: DB): Connection {
  return {
    all: async (sql, params) => (await db.execute(sql, params as Value[] | undefined)).rows as Row[],
    allNow: (sql, params) => db.executeSync(sql, params as Value[] | undefined).rows as Row[],
    batch: async (commands) => {
      await db.executeBatch(commands.map(([sql, params]) => (params === undefined ? [sql] : [sql, params as Value[]])));
    },
    many: async (sql, rows) => {
      await db.executeBatch([[sql, rows as Value[][]]]);
    },
    close: () => db.closeAsync(),
  };
}

const op = (name: string, encrypted: boolean): Engine => ({
  name,
  folder: name,
  open: async (key, file = "mail.db") => {
    const db = openOp({
      name: file,
      location: `${bench.root()}/${name}`,
      ...(encrypted && key !== undefined ? { encryptionKey: key } : {}),
    });
    try {
      for (const pragma of SETTINGS) await db.execute(pragma);
    } catch (error) {
      db.close();
      throw error;
    }
    return throughOp(db);
  },
});

function throughExpo(db: SQLiteDatabase): Connection {
  const inside = async (work: () => Promise<void>): Promise<void> => {
    await db.execAsync("BEGIN");
    try {
      await work();
      await db.execAsync("COMMIT");
    } catch (error) {
      await db.execAsync("ROLLBACK").catch(() => undefined);
      throw error;
    }
  };
  return {
    all: (sql, params) => db.getAllAsync<Row>(sql, (params ?? []) as Value[]),
    allNow: (sql, params) => db.getAllSync<Row>(sql, (params ?? []) as Value[]),
    batch: (commands) =>
      inside(async () => {
        for (const [sql, params] of commands) await db.runAsync(sql, (params ?? []) as Value[]);
      }),
    many: (sql, rows) =>
      inside(async () => {
        const statement = await db.prepareAsync(sql);
        try {
          for (const row of rows) await statement.executeAsync(row as Value[]);
        } finally {
          await statement.finalizeAsync();
        }
      }),
    close: () => db.closeAsync(),
  };
}

const expo: Engine = {
  name: "expo",
  folder: "expo",
  open: async (key, file = "mail.db") => {
    const db = openDatabaseSync(file, { useNewConnection: true }, `${bench.root()}/expo`);
    try {
      if (key !== undefined) await db.execAsync(`PRAGMA key = "${key}"`);
      for (const pragma of SETTINGS) await db.getAllAsync(pragma);
    } catch (error) {
      await db.closeAsync().catch(() => undefined);
      throw error;
    }
    return throughExpo(db);
  },
};

/** The last one is not a candidate: it says what the encryption costs. */
export const ENGINES: readonly Engine[] = [expo, op("op", true), op("op-plain", false)];
