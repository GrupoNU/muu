import type { Email, EmailBodyPart } from "@muu/core/mail/types";

import type { Command, Connection } from "./db";
import { secondOf } from "./dates";
import { plainText } from "./plainText";
import { IN_PLACE, wordsOfTexts } from "./words";

/**
 * What is inside of the messages: their text, and which of their files are on the phone
 * (docs/specs/L2-mobile-store.md §7.7, §9).
 *
 * A body is kept as the server gave it, **uncleaned**: whoever shows it cleans it again, as if
 * it had just arrived (reader/html/sanitize.ts). It is known by the bytes of its message, that
 * never change, so it can be written at any moment without getting ahead of a round (sync.ts).
 *
 * Two things are in the SQL, and not in whoever calls: nothing is given that came under another
 * policy of the server, and nothing is kept nor given for a message that is not here, or is in
 * Spam. What is left of those goes when things are put in order.
 */
export const BODY_TABLES: readonly Command[] = [
  // `received` and `used` in seconds; `used` is 0 until somebody opens it. Without `data`, it was too large to keep.
  // `text`: its words, that whoever searches looks through (words.ts).
  [
    `CREATE TABLE body (blob TEXT PRIMARY KEY, policy TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL, used INTEGER NOT NULL,
      files TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL)`,
  ],
  // What is asked of all of them is answered from here, without going through their text.
  ["CREATE INDEX body_rank ON body (used, received, size, policy, blob)"],
  // `owner`: the message that brought it. `name`: that of the sealed file, which says nothing.
  ["CREATE TABLE file (blob TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, used INTEGER NOT NULL)"],
];

const POLICY = "htmlPolicy";
const CURRENT = `(SELECT value FROM meta WHERE key = '${POLICY}')`;
/** A message with these bytes is here, and is not Spam. */
const IS_WANTED = (blob: string): string => `EXISTS (SELECT 1 FROM message w WHERE w.blob = ${blob} AND ${IN_PLACE("w.pk")})`;
const LISTED = "(SELECT value FROM json_each(?))";
/** The last time that there was a reason to have it. */
const RANK = "max(used, received)";
const DAY = 86_400;

/** As large as the server's two halves of a message can be, with room for its headers. */
export const MOST_BODY = 1_500_000;

/** A text is here twice: as it is, and in the index, that has the place of each of its words. */
const WITH_INDEX = 2.5;

/** What of a message can change, or is in its row. */
type Fixed = Omit<Email, "id" | "blobId" | "threadId" | "mailboxIds" | "keywords" | "receivedAt">;

export interface Missing {
  readonly id: string;
  readonly blob: string;
  readonly second: number;
  /** Of the whole message, files included. */
  readonly size: number;
}

/** How long the thread of the screen works on texts in one go: less than what a frame has, also on a slow phone. */
const TURN_MS = 8;

/**
 * Each text is work for the thread of the screen, that may have something else to do. A timer
 * of zero waits for the next frame, so doing it after each one, however short, was most of what
 * they took.
 */
function givingWay(now: () => number = () => performance.now()): () => Promise<void> {
  let since = now();
  return async () => {
    if (now() - since < TURN_MS) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    since = now();
  };
}

export class MailContents {
  /** What there was when it was counted last, and the most that came in since this began. Counting goes through all of them. */
  private counted = { size: Infinity, at: 0 };
  private added = 0;
  /** How many times something changed of which texts there are. */
  changes = 0;

  constructor(
    private readonly writer: Connection,
    private readonly reader: Connection = writer,
    /** One change at a time, with those of the messages: the words of each one are made of both. */
    private readonly inLine: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
  ) {}

  // -------------------------------------------------------------------------
  // the policy of the server's own cleaning
  // -------------------------------------------------------------------------

  async policy(): Promise<string | undefined> {
    const [row] = await this.writer.all(`SELECT ${CURRENT} AS policy`);
    return typeof row?.policy === "string" ? row.policy : undefined;
  }

  /** From here on, what was kept under another one is not given. It goes with {@link stale}. */
  async setPolicy(policy: string): Promise<void> {
    await this.writer.batch([["INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [POLICY, policy]]]);
    this.changes += 1;
  }

  // -------------------------------------------------------------------------
  // bodies
  // -------------------------------------------------------------------------

  /** The newest messages from that second on whose body is not here. `to`: of that second or older. */
  async missing(from: number, passing: ReadonlySet<string>, count: number, to = Infinity): Promise<readonly Missing[]> {
    const rows = await this.writer.all(
      `SELECT m.id, m.blob, m.pk >> 20 AS second, coalesce(json_extract(m.rest, '$.size'), 0) AS size FROM message m
       WHERE m.pk >= ? AND m.pk < ? AND m.blob <> '' AND NOT EXISTS (SELECT 1 FROM body b WHERE b.blob = m.blob AND b.policy = ${CURRENT})
         AND m.blob NOT IN ${LISTED} AND ${IN_PLACE("m.pk")} ORDER BY m.pk DESC LIMIT ?`,
      [from * 2 ** 20, Math.min((to + 1) * 2 ** 20, Number.MAX_SAFE_INTEGER), JSON.stringify([...passing]), count],
    );
    return rows.map(({ id, blob, second, size }) => ({ id: String(id), blob: String(blob), second: Number(second), size: Number(size) || 0 }));
  }

  /** The second of the message that has so many newer ones. 0: there are not that many. */
  async secondAt(count: number): Promise<number> {
    const [row] = await this.writer.all("SELECT pk >> 20 AS second FROM message ORDER BY pk DESC LIMIT 1 OFFSET ?", [count]);
    return Number(row?.second ?? 0);
  }

  /**
   * Keeps what the server answered under that policy, and lets go of the least wanted past
   * `most`. `used`: when somebody opened them, in seconds; 0 for nobody.
   */
  async keep(emails: readonly Email[], policy: string, { now, used, most }: { readonly now: number; readonly used: number; readonly most: number }): Promise<void> {
    const some: Command[] = [];
    const blobs: string[] = [];
    let added = 0;
    const rest = givingWay();
    for (const email of emails) {
      const { id: _id, blobId, threadId: _thread, mailboxIds: _places, keywords: _keywords, receivedAt, attachments, ...fixed } = email;
      if (blobId === undefined || fixed.bodyValues === undefined) continue;
      await rest();
      const whole = JSON.stringify(fixed satisfies Fixed);
      const [data, files, text] = [whole.length > MOST_BODY ? "" : whole, JSON.stringify(attachments ?? null), await plainText(fixed, rest)];
      blobs.push(blobId);
      // A letter has three bytes at most.
      added += 3 * (data.length + files.length + text.length * WITH_INDEX);
      some.push([
        `INSERT INTO body (blob, policy, size, received, used, files, text, data)
         SELECT ?, ?, length(CAST(? AS BLOB)) + length(CAST(? AS BLOB)) + length(CAST(? AS BLOB)) * ${WITH_INDEX}, ?, ?, ?, ?, ? WHERE ${CURRENT} = ? AND ${IS_WANTED("?")}
         ON CONFLICT (blob) DO UPDATE SET policy = excluded.policy, size = excluded.size, received = excluded.received,
           used = max(used, excluded.used), files = excluded.files, text = excluded.text, data = excluded.data`,
        // A date that is still to come is no reason to have it for ever.
        [blobId, policy, data, files, text, Math.min(secondOf(receivedAt), now), used, files, text, data, policy, blobId],
      ]);
    }
    if (some.length === 0) return;
    await this.inLine(async () => {
      this.added += added;
      await this.writer.batch(wordsOfTexts(JSON.stringify(blobs), some));
      this.changes += 1;
      if (!(await this.isOver(most))) return;
      const over = await this.writer.all(`SELECT blob FROM (SELECT blob, sum(size) OVER (ORDER BY ${RANK} DESC, blob) AS upto FROM body) WHERE upto > ?`, [most]);
      if (over.length > 0) await this.dropNow(over.map(({ blob }) => String(blob)));
    });
  }

  /** What there is of these messages, by their bytes, for whoever cleans it before showing it. */
  async bodies(blobs: readonly string[]): Promise<ReadonlyMap<string, Fixed>> {
    const rows = await this.reader.all(`SELECT blob, files, data FROM body WHERE blob IN ${LISTED} AND data <> '' AND policy = ${CURRENT} AND ${IS_WANTED("body.blob")}`, [JSON.stringify(blobs)]);
    const found = new Map<string, Fixed>();
    for (const { blob, files, data } of rows) {
      try {
        const attachments = JSON.parse(String(files)) as readonly EmailBodyPart[] | null;
        // Nobody said whether it has any, which is not that it has none.
        found.set(String(blob), { ...(JSON.parse(String(data)) as Fixed), ...(attachments === null ? {} : { attachments }) });
      } catch {
        // As if it were not here: it is asked for again.
      }
    }
    return found;
  }

  /** The words of these messages, by their ids, to mark what was looked for. Not for showing as a message. */
  async texts(ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const rows = await this.reader.all(
      `SELECT m.id, b.text FROM message m JOIN body b ON b.blob = m.blob WHERE m.id IN ${LISTED} AND b.text <> '' AND b.policy = ${CURRENT} AND ${IN_PLACE("m.pk")}`,
      [JSON.stringify(ids)],
    );
    return new Map(rows.map(({ id, text }) => [String(id), String(text)]));
  }

  /** Somebody opened them. Said once a day: it is a reason to keep them, and not a diary. */
  async opened(blobs: readonly string[], now: number): Promise<void> {
    await this.writer.batch([[`UPDATE body SET used = ? WHERE blob IN ${LISTED} AND used < ?`, [now, JSON.stringify(blobs), now - DAY]]]);
  }

  /** The files that these messages bring. Only of those whose body is here. */
  async attachments(blobs: readonly string[]): Promise<ReadonlyMap<string, readonly EmailBodyPart[]>> {
    if (blobs.length === 0) return new Map();
    const rows = await this.reader.all(`SELECT blob, files FROM body WHERE blob IN ${LISTED} AND files NOT IN ('[]', 'null') AND policy = ${CURRENT} AND ${IS_WANTED("body.blob")}`, [JSON.stringify(blobs)]);
    return new Map(rows.map(({ blob, files }) => [String(blob), JSON.parse(String(files)) as readonly EmailBodyPart[]]));
  }

  /** How much there is, and the second of the least wanted: with no room, only what is newer comes in. */
  async room(): Promise<{ readonly size: number; readonly least: number }> {
    const at = this.added;
    const [row] = await this.writer.all(`SELECT coalesce(sum(size), 0) AS size, coalesce(min(${RANK}), 0) AS least FROM body`);
    const size = Number(row?.size ?? 0);
    // What came in while it was asked may not be in it.
    this.counted = { size, at };
    return { size, least: Number(row?.least ?? 0) };
  }

  /** Whether there is more than that. It counts only when it may be. */
  async isOver(limit: number): Promise<boolean> {
    return this.counted.size + this.added - this.counted.at > limit && (await this.room()).size > limit;
  }

  /** Some that nobody wants any more: of another policy, of a message that left or is Spam, or not opened nor received since then. */
  async stale(since: number, count: number): Promise<readonly string[]> {
    const rows = await this.writer.all(`SELECT blob FROM body WHERE policy IS NOT ${CURRENT} OR ${RANK} < ? OR NOT ${IS_WANTED("body.blob")} LIMIT ?`, [since, count]);
    return rows.map(({ blob }) => String(blob));
  }

  /** Some that nobody opened, the oldest first. */
  async unopened(count: number): Promise<readonly string[]> {
    return (await this.writer.all("SELECT blob FROM body WHERE used = 0 ORDER BY received LIMIT ?", [count])).map(({ blob }) => String(blob));
  }

  /** Which of these are here, also as too large to be kept. */
  async here(blobs: readonly string[]): Promise<ReadonlySet<string>> {
    const rows = await this.writer.all(`SELECT blob FROM body WHERE blob IN ${LISTED} AND policy = ${CURRENT}`, [JSON.stringify(blobs)]);
    return new Set(rows.map(({ blob }) => String(blob)));
  }

  /** With their words: what can be found of those messages is their preview again. */
  drop(blobs: readonly string[]): Promise<void> {
    return this.inLine(() => this.dropNow(blobs));
  }

  private async dropNow(blobs: readonly string[]): Promise<void> {
    const listed = JSON.stringify(blobs);
    await this.writer.batch(wordsOfTexts(listed, [[`DELETE FROM body WHERE blob IN ${LISTED}`, [listed]]]));
    this.changes += 1;
  }

  // -------------------------------------------------------------------------
  // files: only which ones there are (files.ts has their bytes)
  // -------------------------------------------------------------------------

  async file(blob: string): Promise<{ readonly name: string; readonly size: number } | undefined> {
    const [row] = await this.writer.all(`SELECT name, size FROM file WHERE blob = ? AND ${IS_WANTED("file.owner")}`, [blob]);
    return row === undefined ? undefined : { name: String(row.name), size: Number(row.size) };
  }

  /** One that is already sealed. False: its message is not here, or is Spam, and it has to go. */
  async addFile({ blob, owner, name, size }: { readonly blob: string; readonly owner: string; readonly name: string; readonly size: number }, now: number): Promise<boolean> {
    await this.writer.batch([[`INSERT OR REPLACE INTO file (blob, owner, name, size, used) SELECT ?, ?, ?, ?, ? WHERE ${IS_WANTED("?")}`, [blob, owner, name, size, now, owner]]]);
    return (await this.file(blob))?.name === name;
  }

  async openedFile(blob: string, now: number): Promise<void> {
    await this.writer.batch([["UPDATE file SET used = ? WHERE blob = ?", [now, blob]]]);
  }

  /** The least used past `most`, and those whose message left, are not counted any more. The names that stay. */
  async tidyFiles(most: number): Promise<ReadonlySet<string>> {
    await this.writer.batch([
      [`DELETE FROM file WHERE NOT ${IS_WANTED("file.owner")}`],
      ["DELETE FROM file WHERE blob IN (SELECT blob FROM (SELECT blob, sum(size) OVER (ORDER BY used DESC, blob) AS upto FROM file) WHERE upto > ?)", [most]],
    ]);
    return new Set((await this.writer.all("SELECT name FROM file")).map(({ name }) => String(name)));
  }

  dropFile(name: string): Promise<void> {
    return this.writer.batch([["DELETE FROM file WHERE name = ?", [name]]]);
  }
}
