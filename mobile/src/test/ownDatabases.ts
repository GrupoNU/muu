import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { MemoryWriting } from "../compose/memoryWriting";
import type { Command, Connection, Driver, Value } from "../store/db";
import { nodeDriver } from "./database";
import type { MemoryStores } from "./stores";

const roots: string[] = [];
const left = new Set<Connection>();
afterAll(async () => {
  for (const connection of left) await connection.close().catch(() => undefined);
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * Databases in files, for the stores in memory. Each one is known by its key, which goes with
 * the folder when that is set aside. As with the phone's library, one that is opened where
 * there is no folder makes it: `strays` has them, and there must be none.
 */
export class Databases {
  private readonly root = mkdtempSync(join(tmpdir(), "muu-own-"));
  readonly strays: string[] = [];
  /** What happens before each transaction. Rejecting, it is not made. */
  before: (commands: readonly Command[]) => Promise<void> = () => Promise.resolve();
  /** What the library says instead of doing it, by its code. `file`: "own.db" or "mail.db". */
  fails: (file: string, sql: string, params: readonly Value[], key: string) => number | undefined = () => undefined;
  /** What a close waits for. */
  beforeClose: (file: string) => Promise<void> = () => Promise.resolve();
  /** Opening never ends. */
  hangs = false;
  /** Transactions that were made. */
  written = 0;
  /** How many are open now. */
  open = 0;

  constructor(private readonly stores: MemoryStores) {
    roots.push(this.root);
  }

  readonly driver: Driver = async (folder, file, key) => {
    if (this.hangs) return new Promise(() => undefined);
    if (!this.stores.isThere(folder)) this.strays.push(folder);
    for (const { accounts, files } of [...this.stores.held.values(), ...this.stores.aside.values()]) {
      const id = accounts.find(({ own }) => own === key)?.id;
      if (id !== undefined) files.set(id, new Set([...(files.get(id) ?? []), file]));
    }
    const connection = await nodeDriver()(this.root, `${key}.${file}`, key);
    left.add(connection);
    this.open += 1;
    const seen = (sql: string, params: readonly Value[] = []): void => {
      const code = this.fails(file, sql, params, key);
      if (code !== undefined) throw Object.assign(new Error("the library's own words"), { code });
    };
    return {
      ...connection,
      all: async (sql, params) => {
        seen(sql, params);
        return connection.all(sql, params);
      },
      batch: async (commands) => {
        await this.before(commands);
        for (const [sql, params] of commands) seen(sql, params);
        await connection.batch(commands);
        this.written += 1;
      },
      close: async () => {
        await this.beforeClose(file);
        this.open -= 1;
        left.delete(connection);
        return connection.close();
      },
    };
  };

  /** The copy of an account goes from the disk, as the phone does when it is erased. */
  forgetMail(key: string): void {
    for (const end of ["", "-wal", "-shm", "-journal"]) rmSync(join(this.root, `${key}.mail.db${end}`), { force: true });
  }

  /** Looks at one from outside, or changes it, whoever has it open. */
  sql(key: string, sql: string, ...values: string[]): Record<string, unknown>[] {
    const database = new DatabaseSync(join(this.root, `${key}.own.db`));
    try {
      const known = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'draft'").all().length > 0;
      return known ? database.prepare(sql).all(...values) : [];
    } finally {
      database.close();
    }
  }
}

/** The folder of before, and those of the stores: files go nowhere that is not there. */
export class StoreWriting extends MemoryWriting {
  constructor(private readonly stores: MemoryStores) {
    super();
    stores.onMove = (from, to) => void super.move(from, to);
    stores.onDelete = (folder) => void super.erase(folder);
  }

  override move(from: string, to: string): Promise<void> {
    const folder = /^(mail\/.+)\/outgoing\//.exec(to)?.[1];
    if (folder !== undefined && !this.stores.isThere(`/phone/${folder}`)) return Promise.reject(new Error("The account is not on this phone"));
    return super.move(from, to);
  }
}
