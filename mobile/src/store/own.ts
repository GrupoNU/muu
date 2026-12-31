import { StoreError, type Command, type Connection } from "./db";

/**
 * What is in `own.db`: what somebody wrote on this phone and is nowhere else
 * (docs/specs/L2-mobile-store.md §4.4). It knows nothing of what is inside a draft.
 *
 * A step of {@link STEPS} is never changed once it is in a published version: phones
 * are somewhere among them. A new one only adds or rewrites, and never starts again.
 */
const STEPS: readonly (readonly Command[])[] = [
  [
    ["CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID"],
    ["CREATE TABLE draft (id TEXT PRIMARY KEY, data TEXT NOT NULL)"],
    ["CREATE TABLE quote (draft TEXT PRIMARY KEY, data TEXT NOT NULL)"],
    [
      "CREATE TABLE action (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, targets TEXT NOT NULL, change TEXT NOT NULL, made INTEGER NOT NULL, asked INTEGER, undoes INTEGER)",
    ],
    ["CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID"],
  ],
  // Who asked for an action, under which epoch its ids were true, and when it was answered (actions.ts).
  [
    ["ALTER TABLE action ADD COLUMN signin TEXT NOT NULL DEFAULT ''"],
    ["ALTER TABLE action ADD COLUMN epoch TEXT"],
    ["ALTER TABLE action ADD COLUMN answered INTEGER"],
  ],
];

export interface DraftRow {
  readonly id: string;
  readonly data: string;
  /** Undefined: leave the one there is, if any. */
  readonly quote?: string | undefined;
}

/** A draft on its way in, and which of its states it is in the place it comes from. */
export interface IncomingRow extends DraftRow {
  readonly state: string;
}

/**
 * Brings it to the version of this app, one transaction for each step. One that a newer app
 * made is not touched: rejects with "newer".
 */
export function prepareOwn(connection: Connection): Promise<void> {
  // What is being written and what was done to the mail share it, and may ask at the same moment.
  const known = preparing.get(connection);
  if (known !== undefined) return known;
  const made = prepareNow(connection).finally(() => preparing.delete(connection));
  preparing.set(connection, made);
  return made;
}
const preparing = new WeakMap<Connection, Promise<void>>();

async function prepareNow(connection: Connection): Promise<void> {
  const [row] = await connection.all("PRAGMA user_version");
  const version = Number(row?.user_version);
  if (!Number.isInteger(version) || version > STEPS.length) throw new StoreError("newer");
  for (let step = version; step < STEPS.length; step += 1) {
    await connection.batch([...(STEPS[step] ?? []), [`PRAGMA user_version = ${step + 1}`]]);
  }
}

/** More than any phone has written. A number of row grows each time that a draft is stored. */
const MOST_ROWS = 100_000;

/** The questions and the changes, for a connection that {@link prepareOwn} went through. */
export class OwnRows {
  /** Rows that {@link rescue} knows that were there, and could not read. */
  unreadable = 0;
  /** Something failed for another reason: it may be read another day. */
  isUnsure = false;

  /** `isDamaged`: some of its pages do not open, and each row is read by itself. */
  constructor(
    private readonly connection: Connection,
    private readonly isDamaged = false,
  ) {}

  async drafts(): Promise<readonly DraftRow[]> {
    if (this.isDamaged) return this.rescue();
    const rows = await this.connection.all("SELECT id, data FROM draft ORDER BY id");
    return rows.map(({ id, data }) => ({ id: String(id), data: String(data) }));
  }

  /** What can be read of a damaged one: the names are in pages apart from what they name. */
  private async rescue(): Promise<readonly DraftRow[]> {
    const { connection } = this;
    const found: DraftRow[] = [];
    this.unreadable = 0;
    this.isUnsure = false;
    const failed = (error: unknown): void => {
      this.isUnsure ||= !(error instanceof StoreError && error.trouble === "damaged");
    };
    const read = async (where: string, value: string | number): Promise<void> => {
      try {
        const [row] = await connection.all(`SELECT id, data FROM draft WHERE ${where} = ?`, [value]);
        if (row !== undefined) found.push({ id: String(row.id), data: String(row.data) });
      } catch (error) {
        failed(error);
        this.unreadable += 1;
      }
    };
    const ids = await connection.all("SELECT id FROM draft ORDER BY id").catch((error: unknown) => {
      failed(error);
      return undefined;
    });
    if (ids !== undefined) {
      for (const { id } of ids) await read("id", String(id));
      return found;
    }
    // Without the names, by their places. How many were in one that does not open, nobody knows.
    const last = await connection.all("SELECT max(rowid) AS n FROM draft").then(([row]) => Number(row?.n ?? 0), () => MOST_ROWS);
    let inRow = 0;
    for (let row = 1; row <= Math.min(last, MOST_ROWS); row += 1) {
      const before: number = this.unreadable;
      await read("rowid", row);
      inRow = this.unreadable > before ? inRow + 1 : 0;
      // The root of the table: there is no way to anything.
      if (inRow === row && inRow >= 100) break;
    }
    this.unreadable = Math.min(this.unreadable, 1);
    return found;
  }

  /** On the disk when it resolves (`synchronous=FULL`). */
  put(id: string, data: string): Promise<void> {
    return this.connection.batch([["INSERT OR REPLACE INTO draft (id, data) VALUES (?, ?)", [id, data]]]);
  }

  putQuote(id: string, data: string): Promise<void> {
    return this.connection.batch([["INSERT OR REPLACE INTO quote (draft, data) VALUES (?, ?)", [id, data]]]);
  }

  async quote(id: string): Promise<string | undefined> {
    try {
      const [row] = await this.connection.all("SELECT data FROM quote WHERE draft = ?", [id]);
      return row === undefined ? undefined : String(row.data);
    } catch (error) {
      // As one that was lost: whoever sends it is told.
      if (this.isDamaged) return undefined;
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await this.connection.batch([
        ["DELETE FROM draft WHERE id = ?", [id]],
        ["DELETE FROM quote WHERE draft = ?", [id]],
      ]);
    } catch (error) {
      // It may not be able to change any more. Who took it in has a mark ({@link took}).
      if (!this.isDamaged) throw error;
    }
  }

  /** Quotes whose draft never got to be written. */
  forgetLooseQuotes(): Promise<void> {
    return this.connection.batch([["DELETE FROM quote WHERE draft NOT IN (SELECT id FROM draft)"]]);
  }

  /**
   * Takes in a draft that was somewhere else, once: from then on only the one here counts,
   * also after it was sent and is gone. So whatever stays in the other place, because it
   * could not be erased, never comes back as something to send. False when it is not here
   * any more.
   */
  async takeIn({ id, data, quote, state }: IncomingRow): Promise<boolean> {
    const mark = `took:${id}`;
    const isNew = (await this.took(id)) === undefined;
    if (isNew) await this.connection.batch([
      ["INSERT OR IGNORE INTO draft (id, data) VALUES (?, ?)", [id, data]],
      ...(quote === undefined ? [] : [["INSERT OR IGNORE INTO quote (draft, data) VALUES (?, ?)", [id, quote]] as const]),
      ["INSERT INTO meta (key, value) VALUES (?, ?)", [mark, state]],
    ]);
    const [row] = await this.connection.all("SELECT data FROM draft WHERE id = ?", [id]);
    // Read back, before whoever had it erases theirs.
    if (isNew && row === undefined) throw new StoreError("unknown");
    return row !== undefined;
  }

  /** Which state of a draft was taken in, although it changed or left since. */
  async took(id: string): Promise<string | undefined> {
    const [row] = await this.connection.all("SELECT value FROM meta WHERE key = ?", [`took:${id}`]);
    return row === undefined ? undefined : String(row.value);
  }

  private async has(mark: string): Promise<boolean> {
    return (await this.connection.all("SELECT 1 AS here FROM meta WHERE key = ?", [mark])).length > 0;
  }

  async setting(key: string): Promise<string | undefined> {
    const [row] = await this.connection.all("SELECT value FROM setting WHERE key = ?", [key]);
    return row === undefined ? undefined : String(row.value);
  }

  setSetting(key: string, value: string | undefined): Promise<void> {
    return this.connection.batch([
      value === undefined ? ["DELETE FROM setting WHERE key = ?", [key]] : ["INSERT OR REPLACE INTO setting (key, value) VALUES (?, ?)", [key, value]],
    ]);
  }

  /** The same as {@link takeIn}, for a setting. */
  async takeInSetting(key: string, value: string): Promise<void> {
    const mark = `took setting:${key}`;
    if (await this.has(mark)) return;
    await this.connection.batch([
      ["INSERT OR IGNORE INTO setting (key, value) VALUES (?, ?)", [key, value]],
      ["INSERT INTO meta (key, value) VALUES (?, '1')", [mark]],
    ]);
  }
}
