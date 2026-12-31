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

/** The questions and the changes, for a connection that {@link prepareOwn} went through. */
export class OwnRows {
  constructor(private readonly connection: Connection) {}

  async drafts(): Promise<readonly DraftRow[]> {
    const rows = await this.connection.all("SELECT id, data FROM draft ORDER BY id");
    return rows.map(({ id, data }) => ({ id: String(id), data: String(data) }));
  }

  /** On the disk when it resolves (`synchronous=FULL`). */
  put(id: string, data: string): Promise<void> {
    return this.connection.batch([["INSERT OR REPLACE INTO draft (id, data) VALUES (?, ?)", [id, data]]]);
  }

  putQuote(id: string, data: string): Promise<void> {
    return this.connection.batch([["INSERT OR REPLACE INTO quote (draft, data) VALUES (?, ?)", [id, data]]]);
  }

  async quote(id: string): Promise<string | undefined> {
    const [row] = await this.connection.all("SELECT data FROM quote WHERE draft = ?", [id]);
    return row === undefined ? undefined : String(row.data);
  }

  remove(id: string): Promise<void> {
    return this.connection.batch([
      ["DELETE FROM draft WHERE id = ?", [id]],
      ["DELETE FROM quote WHERE draft = ?", [id]],
    ]);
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
