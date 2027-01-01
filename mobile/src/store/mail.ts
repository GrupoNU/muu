import type { Email, Mailbox } from "@muu/core/mail/types";

import { BODY_TABLES, MailContents } from "./contents";
import { secondOf } from "./dates";
import { StoreError, type Command, type Connection, type Row, type Value } from "./db";
import { filterKeywords, HAS_ATTACHMENT, KEYWORD_FLAGS } from "./mailFlags";
import { isInBranch, QUESTION_INDEXES, walkOfBranch, wordsOnly, type Branch, type Question } from "./question";
import { behind, followed, FORGET, FORGET_BY, FORGET_ERASED_EVERY, FORGET_EVERY, forgotten, LAST_BEHIND, NEXT_BEHIND, seenSince, WHAT_IS_LEFT, wordsOfMessages } from "./words";

export { secondOf };

/**
 * What is in `mail.db`: a copy of the mail of one account, that can be downloaded again
 * (docs/specs/L2-mobile-store.md §4.2, §4.3).
 *
 * The number of a message is its date, so the order of the table is the order of the list and
 * no page sorts anything. Conversations are counted when mail arrives and not when it is
 * shown: {@link MailRows.write} does it in the transaction that touched them.
 */
const VERSION = 3;
const TABLES: readonly Command[] = [
  ["CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID"],
  ["CREATE TABLE mailbox (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, role TEXT, data TEXT NOT NULL)"],
  [
    `CREATE TABLE message (
      pk INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, blob TEXT NOT NULL, thread TEXT NOT NULL, flags INTEGER NOT NULL,
      from_name TEXT, from_email TEXT, subject TEXT, preview TEXT, rest TEXT NOT NULL, seen INTEGER NOT NULL)`,
  ],
  ["CREATE INDEX message_thread ON message (thread, pk)"],
  ["CREATE INDEX message_blob ON message (blob)"],
  ...QUESTION_INDEXES.map((sql): Command => [sql]),
  ["CREATE TABLE place (mailbox INTEGER NOT NULL, pk INTEGER NOT NULL, PRIMARY KEY (mailbox, pk)) WITHOUT ROWID"],
  ["CREATE INDEX place_pk ON place (pk)"],
  ["CREATE TABLE label (keyword TEXT NOT NULL, pk INTEGER NOT NULL, PRIMARY KEY (keyword, pk)) WITHOUT ROWID"],
  ["CREATE INDEX label_pk ON label (pk)"],
  [
    `CREATE TABLE convo (
      mailbox INTEGER NOT NULL, latest INTEGER NOT NULL, thread TEXT NOT NULL,
      count INTEGER NOT NULL, unread INTEGER NOT NULL, starred INTEGER NOT NULL, PRIMARY KEY (mailbox, latest)) WITHOUT ROWID`,
  ],
  ["CREATE INDEX convo_thread ON convo (thread)"],
  ["CREATE TABLE base (id TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID"],
  ...BODY_TABLES,
  [
    `CREATE VIRTUAL TABLE words USING fts5 (
      subject, people, content, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2")`, // secret-guard:allow (an FTS5 option)
  ],
];

/**
 * Makes the tables of a new one. Rejects with "newer" for any other version than this one,
 * newer or older: it is a copy, and whoever opens it begins again from nothing.
 */
export async function prepareMail(connection: Connection): Promise<void> {
  const [row] = await connection.all("PRAGMA user_version");
  if (row?.user_version === VERSION) return;
  if (row?.user_version !== 0) throw new StoreError("newer");
  await connection.batch([...TABLES, [`PRAGMA user_version = ${VERSION}`]]);
}

/** Room for a million messages in one second. The date times this is still exact in JavaScript. */
const PER_SECOND = 2 ** 20;

const dateOf = (pk: number): string => new Date(Math.floor(pk / PER_SECOND) * 1000).toISOString().replace(".000Z", "Z");

/** What the list shows, as the store can walk it. */
export type Walk =
  | { readonly kind: "folder"; readonly mailboxId: string }
  /** The messages with a keyword: in one folder, or in any that is not one of `hidden`. */
  | { readonly kind: "keyword"; readonly keyword: string; readonly mailboxId?: string | undefined; readonly hidden: readonly string[] }
  | { readonly kind: "all"; readonly hidden: readonly string[] };

/** Where a page begins: under this message, wherever it is by now. */
export type Below = Pick<Email, "id" | "receivedAt">;

/** One conversation: the message that stands for it in that walk, and all of its messages. */
export interface Conversation {
  readonly latest: Email;
  readonly messages: readonly Email[];
}

/** What was done here and the copy does not have yet (wishes.ts). */
export interface Over {
  /** The messages it is about. */
  readonly ids: readonly string[];
  /** One of them as it will be, whatever it was before. */
  paint(email: Email): Email;
}

export interface PageOver {
  readonly conversations: readonly Conversation[];
  /** How many of the copy it went through, some of which may not be in it. Fewer than asked for: there are no more. */
  readonly read: number;
  /** Where the next one begins, for who shows none of these. */
  readonly next: number | undefined;
}

export interface Found extends PageOver {
  readonly more: boolean;
}

export interface Change {
  /** As the server has them now, with every property of the list. */
  readonly emails?: readonly Email[];
  /** What can change of messages that are here already, with the same bytes and the same date. */
  readonly light?: readonly Light[];
  /** Ids that name nothing any more. */
  readonly gone?: readonly string[];
  /** They are as they were on the server, and only too old to be here. Without it, they were erased for good. */
  readonly why?: "age";
  /** The folders of the account, all of them. One that is not there any more takes its places with it. */
  readonly mailboxes?: readonly Mailbox[];
  /** Folders that the server calls by another id now. */
  readonly renamed?: ReadonlyMap<string, string>;
  /** Kept next to the mail, in the same transaction. */
  readonly meta?: Readonly<Record<string, string>>;
  /** The reconciliation that saw these messages (§7.4). */
  readonly pass?: number;
}

export type Light = Pick<Email, "id" | "blobId" | "mailboxIds" | "keywords" | "threadId" | "receivedAt">;

/** What is known here of a message, to tell whether an answer is about the same one. */
export interface Known {
  readonly blob: string;
  readonly thread: string;
  readonly second: number;
}

const COLUMNS = `m.pk, m.id, m.blob, m.thread, m.flags, m.from_name, m.from_email, m.subject, m.preview, m.rest,
  (SELECT json_group_array(b.id) FROM place p JOIN mailbox b ON b.n = p.mailbox WHERE p.pk = m.pk) AS places,
  (SELECT json_group_array(l.keyword) FROM label l WHERE l.pk = m.pk) AS labels`;

/** In a folder that counts: not in one of the hidden, and in some. */
const VISIBLE = (pk: string): string =>
  `EXISTS (SELECT 1 FROM place v WHERE v.pk = ${pk})
   AND NOT EXISTS (SELECT 1 FROM place h JOIN mailbox b ON b.n = h.mailbox WHERE h.pk = ${pk} AND b.id IN (SELECT value FROM json_each(?2)))`;

/**
 * The walks. Each one goes down a key that is already in order, and stops at the page. In the
 * second and the third, the newest message of the conversation that is in the walk stands for
 * it, and the others are passed over when their turn comes.
 *
 * ?1: below which number. ?2: the folder, or the hidden ones. ?3: how many. ?4: the keyword.
 */
export const WALKS = {
  folder: `SELECT c.latest AS pk, c.thread FROM convo c
    WHERE c.mailbox = (SELECT n FROM mailbox WHERE id = ?2) AND c.latest < ?1 ORDER BY c.latest DESC LIMIT ?3`,
  keywordIn: `SELECT l.pk, m.thread FROM label l CROSS JOIN message m ON m.pk = l.pk
    WHERE l.keyword = ?4 AND l.pk < ?1 AND EXISTS (SELECT 1 FROM place p WHERE p.pk = l.pk AND p.mailbox = (SELECT n FROM mailbox WHERE id = ?2))
      AND NOT EXISTS (SELECT 1 FROM message n JOIN label o ON o.pk = n.pk AND o.keyword = l.keyword JOIN place q ON q.pk = n.pk AND q.mailbox = (SELECT n FROM mailbox WHERE id = ?2)
        WHERE n.thread = m.thread AND n.pk > l.pk)
    ORDER BY l.pk DESC LIMIT ?3`,
  keyword: `SELECT l.pk, m.thread FROM label l CROSS JOIN message m ON m.pk = l.pk
    WHERE l.keyword = ?4 AND l.pk < ?1 AND ${VISIBLE("l.pk")}
      AND NOT EXISTS (SELECT 1 FROM message n JOIN label o ON o.pk = n.pk AND o.keyword = l.keyword WHERE n.thread = m.thread AND n.pk > l.pk AND ${VISIBLE("n.pk")})
    ORDER BY l.pk DESC LIMIT ?3`,
  all: `SELECT m.pk, m.thread FROM message m
    WHERE m.pk < ?1 AND ${VISIBLE("m.pk")}
      AND NOT EXISTS (SELECT 1 FROM message n WHERE n.thread = m.thread AND n.pk > m.pk AND ${VISIBLE("n.pk")})
    ORDER BY m.pk DESC LIMIT ?3`,
} as const;

/** The copy of one account, open twice: a list never waits for what is being written. */
export class MailRows {
  /** One change at a time: the numbers of new messages are looked for before they are written. */
  private line: Promise<unknown> = Promise.resolve();
  /** No folder changed since it was looked at. */
  private isFollowed = false;
  /** How many times something was written of the messages. */
  private changes = 0;
  /** What {@link textSince} said. It goes through every message with a text, so it is asked once until something changes. */
  private texts: { readonly stamp: string; readonly since: Promise<number | null | undefined> } | undefined;
  /** What was left when it began to go. */
  private forgetting: { readonly left: Value; readonly erased: Value } | undefined;
  /** What is inside of these messages. */
  readonly contents: MailContents;

  constructor(
    private readonly writer: Connection,
    private readonly reader: Connection = writer,
  ) {
    this.contents = new MailContents(writer, reader, (work) => this.inLine(work));
  }

  // -------------------------------------------------------------------------
  // writing
  // -------------------------------------------------------------------------

  /** All of it or nothing, and doing it twice gives the same. */
  write(change: Change): Promise<void> {
    return this.inLine(async () => {
      await this.writeNow(change);
      // After it: who asks meanwhile may have read what there was.
      this.changes += 1;
    });
  }

  private inLine<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.line.then(work);
    this.line = mine.catch(() => undefined);
    return mine;
  }

  private async writeNow({ emails = [], light: lights = [], gone = [], mailboxes, renamed, meta = {}, pass = 0, why }: Change): Promise<void> {
    // The last word about a message is the one that counts, and the whole one before a part of it.
    const now = [...new Map(emails.map((email) => [email.id, email])).values()];
    const whole = new Set(now.map(({ id }) => id));
    const light = [...new Map(lights.map((email) => [email.id, email])).values()].filter(({ id }) => !whole.has(id));
    const said = new Set([...whole, ...light.map(({ id }) => id)]);
    const known = await this.rowsOf([...said, ...gone]);
    const leaving = gone.flatMap((id) => (said.has(id) ? [] : (known.get(id) ?? [])));
    const changed = light.map((email) => {
      const row = known.get(email.id);
      // Whoever asked had to look first. Passing over it would leave the copy wrong and nobody told.
      if (row === undefined || !isSame(row, email)) throw new StoreError("unknown");
      return { email, pk: row.pk };
    });
    const stay = new Map<string, number>();
    for (const email of now) {
      const before = known.get(email.id);
      if (before === undefined) continue;
      // Its id names other bytes: another message, that takes nothing of the one there was.
      if (!isSame(before, email)) leaving.push(before);
      else stay.set(email.id, before.pk);
    }
    const numbers = await this.numbers(now.filter(({ id }) => !stay.has(id)), new Set(leaving.map(({ pk }) => pk)));
    const pkOf = (email: Email): number => stay.get(email.id) ?? numbers.get(email.id) ?? 0;

    const rewritten = [...stay.values(), ...leaving.map(({ pk }) => pk)];
    const touched = JSON.stringify([...rewritten, ...changed.map(({ pk }) => pk)]);
    const placed = [...now.map((email) => ({ email, pk: pkOf(email) })), ...changed];
    const threads = JSON.stringify([...new Set([...[...known.values()].map(({ thread }) => thread), ...placed.map(({ email }) => threadOf(email))])]);
    const places = placed.flatMap(({ email, pk }) => Object.entries(email.mailboxIds ?? {}).flatMap(([id, isIn]) => (isIn ? [[pk, id] as const] : [])));
    const labels = placed.flatMap(({ email, pk }) => filterKeywords(email.keywords).map((keyword) => [pk, keyword] as const));
    if (mailboxes !== undefined) this.isFollowed = false;
    const around: Command[] = [
      ...(renamed === undefined ? [] : renameCommands(renamed)),
      ...(mailboxes === undefined ? [] : [...(await this.leftBehind(mailboxes, renamed)), ...mailboxCommands(mailboxes)]),
      ...Object.entries(meta).map(([key, value]): Command => ["INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key, value]]),
    ];
    if (placed.length === 0 && leaving.length === 0) {
      if (around.length > 0) await this.writer.batch(around);
      return;
    }
    await this.writer.batch([
      ...around,
      ["DELETE FROM place WHERE pk IN (SELECT value FROM json_each(?))", [touched]],
      ["DELETE FROM label WHERE pk IN (SELECT value FROM json_each(?))", [touched]],
      ["DELETE FROM message WHERE pk IN (SELECT value FROM json_each(?))", [JSON.stringify(leaving.map(({ pk }) => pk))]],
      [
        `INSERT INTO message (pk, id, blob, thread, flags, from_name, from_email, subject, preview, rest, seen)
         SELECT value->>0, value->>1, value->>2, value->>3, value->>4, value->>5, value->>6, value->>7, value->>8, value->>9, ? FROM json_each(?) WHERE true
         ON CONFLICT (pk) DO UPDATE SET blob = iif(excluded.blob = '', blob, excluded.blob), thread = excluded.thread, flags = excluded.flags, from_name = excluded.from_name, from_email = excluded.from_email,
           subject = excluded.subject, preview = excluded.preview, rest = excluded.rest, seen = excluded.seen`,
        [pass, JSON.stringify(now.map((email) => columnsOf(email, pkOf(email))))],
      ],
      [
        `UPDATE message SET thread = v.thread, flags = (message.flags & ${HAS_ATTACHMENT}) | v.flags, seen = ?,
           rest = iif(v.own, json_set(message.rest, '$.ownThread', json('true')), json_remove(message.rest, '$.ownThread'))
         FROM (SELECT value->>0 AS pk, value->>1 AS thread, value->>2 AS flags, value->>3 AS own FROM json_each(?)) v WHERE message.pk = v.pk`,
        [pass, JSON.stringify(changed.map(({ email, pk }) => [pk, threadOf(email), flagsOf(email.keywords), email.threadId === undefined ? 1 : 0]))],
      ],
      ["INSERT OR IGNORE INTO mailbox (id, data) SELECT DISTINCT value->>1, '{}' FROM json_each(?)", [JSON.stringify(places)]],
      ["INSERT OR IGNORE INTO place (mailbox, pk) SELECT b.n, e.value->>0 FROM json_each(?) e JOIN mailbox b ON b.id = e.value->>1", [JSON.stringify(places)]],
      ["INSERT OR IGNORE INTO label (keyword, pk) SELECT value->>1, value->>0 FROM json_each(?)", [JSON.stringify(labels)]],
      ...wordsOfMessages([...new Set([...rewritten, ...now.map(pkOf)])], changed.map(({ pk }) => pk), why === "age" ? [] : leaving.map(({ pk }) => pk)),
      ["DELETE FROM convo WHERE thread IN (SELECT value FROM json_each(?))", [threads]],
      [
        // Counted whole, wherever its messages are: the row says how many there are.
        `INSERT INTO convo (mailbox, latest, thread, count, unread, starred)
         SELECT p.mailbox, max(m.pk), m.thread, w.count, w.unread, w.starred
         FROM json_each(?) t
         JOIN (SELECT thread, count(*) AS count, sum(flags & ${KEYWORD_FLAGS.$seen} = 0) AS unread, sum(flags & ${KEYWORD_FLAGS.$flagged} <> 0) AS starred
               FROM message WHERE thread IN (SELECT value FROM json_each(?)) GROUP BY thread) w ON w.thread = t.value
         JOIN message m ON m.thread = t.value JOIN place p ON p.pk = m.pk
         GROUP BY p.mailbox, m.thread`,
        [threads, threads],
      ],
    ]);
  }

  /** The next free number in the second of each new message. */
  private async numbers(emails: readonly Email[], freed: ReadonlySet<number>): Promise<ReadonlyMap<string, number>> {
    const seconds = [...new Set(emails.map(({ receivedAt }) => secondOf(receivedAt)))];
    if (seconds.length === 0) return new Map();
    const rows = await this.writer.all(
      `SELECT value AS second, (SELECT max(pk) FROM message WHERE pk >= value * ${PER_SECOND} AND pk < (value + 1) * ${PER_SECOND}) AS top FROM json_each(?)`,
      [JSON.stringify(seconds)],
    );
    const next = new Map(rows.map(({ second, top }) => [Number(second), top === null ? Number(second) * PER_SECOND : Number(top) + 1]));
    const numbers = new Map<string, number>();
    for (const { id, receivedAt } of emails) {
      const second = secondOf(receivedAt);
      const pk = next.get(second) ?? 0;
      if (freed.has(pk) || pk >= (second + 1) * PER_SECOND) throw new StoreError("unknown");
      numbers.set(id, pk);
      next.set(second, pk + 1);
    }
    return numbers;
  }

  setMailboxes(mailboxes: readonly Mailbox[]): Promise<void> {
    return this.write({ mailboxes });
  }

  /** The disk is full: what leaves makes room for what comes. */
  isTight = false;

  /** Gives the disk back the room of what left, when it has enough. */
  async shrink(): Promise<void> {
    if (this.isTight) return;
    await this.writer.all("PRAGMA incremental_vacuum(1000)");
  }

  /** Whether a message has words depends on its folders: of these, some may be Spam now, or not any more, or not be there. */
  private async leftBehind(mailboxes: readonly Mailbox[], renamed?: ReadonlyMap<string, string>): Promise<readonly Command[]> {
    const isSpam = new Map(mailboxes.map(({ id, role }) => [id, role === "junk"]));
    const others = (await this.writer.all("SELECT n, id, role FROM mailbox")).flatMap(({ n, id, role }) => (isSpam.get(renamed?.get(String(id)) ?? String(id)) === (role === "junk") ? [] : [Number(n)]));
    if (others.length === 0) return [];
    const pks = await this.writer.all("SELECT DISTINCT pk FROM place WHERE mailbox IN (SELECT value FROM json_each(?))", [JSON.stringify(others)]);
    const [row] = await this.writer.all(LAST_BEHIND);
    return behind(pks.map(({ pk }) => Number(pk)), Number(row?.last ?? 0) + 1);
  }

  /** The words of some messages whose folder is not what it was. False: there are none. */
  followFolders(): Promise<boolean> {
    if (this.isFollowed) return Promise.resolve(false);
    return this.inLine(async () => {
      const [next] = await this.writer.all(NEXT_BEHIND);
      this.isFollowed = next === undefined;
      if (next === undefined) return false;
      await this.writer.batch([...wordsOfMessages([], JSON.parse(String(next.value)) as number[]), followed(String(next.key))]);
      return true;
    });
  }

  /**
   * Takes out of the file the words of what left, some pages each time. False: there is nothing
   * to take, or not now. `now` in seconds. Without `isQuiet` there is something else to do, that
   * goes first for a day at most. One that began goes on until its end.
   */
  forgetWords(now: number, isQuiet = true): Promise<boolean> {
    return this.inLine(async () => {
      if (this.forgetting === undefined) {
        const [{ left = null, settled = null, erased = null, since = null } = {}] = await this.writer.all(WHAT_IS_LEFT);
        if (left === null) return false;
        if (since === null) await this.writer.batch([seenSince(now)]);
        // With a clock that went back, the day is over too.
        const isLate = since !== null && Math.abs(now - Number(since)) >= FORGET_BY;
        const isDue = Math.abs(now - Number(settled ?? 0)) >= (erased === null ? FORGET_EVERY : FORGET_ERASED_EVERY);
        if (!isLate && !(isDue && isQuiet)) return false;
        this.forgetting = { left, erased };
      }
      const before = await this.changedRows();
      await this.writer.batch([FORGET]);
      // What SQLite says to look at: a step with nothing to do changes one row at most.
      if ((await this.changedRows()) - before >= 2) return true;
      await this.writer.batch(forgotten(this.forgetting, now));
      this.forgetting = undefined;
      // What was there is in the file of the last changes too.
      await this.writer.all("PRAGMA wal_checkpoint(TRUNCATE)");
      await this.shrink();
      return false;
    });
  }

  private async changedRows(): Promise<number> {
    const [row] = await this.writer.all("SELECT total_changes() AS n");
    return Number(row?.n ?? 0);
  }

  // -------------------------------------------------------------------------
  // for the rounds, that write what they find here (sync.ts)
  // -------------------------------------------------------------------------

  private async rowsOf(ids: readonly string[]): Promise<ReadonlyMap<string, Known & { readonly pk: number }>> {
    const rows = await this.writer.all("SELECT id, pk, blob, thread FROM message WHERE id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)]);
    return new Map(
      rows.map(({ id, pk, blob, thread }) => [String(id), { pk: Number(pk), blob: String(blob), thread: String(thread), second: Math.floor(Number(pk) / PER_SECOND) }]),
    );
  }

  known(ids: readonly string[]): Promise<ReadonlyMap<string, Known>> {
    return this.rowsOf(ids);
  }

  /** Which of these conversations have a message here. */
  async knownThreads(threads: readonly string[]): Promise<ReadonlySet<string>> {
    const rows = await this.writer.all("SELECT DISTINCT thread FROM message WHERE thread IN (SELECT value FROM json_each(?))", [JSON.stringify(threads)]);
    return new Set(rows.map(({ thread }) => String(thread)));
  }

  /** One message for each of these bytes, whatever its id, and the reconciliation that last saw it. */
  async byBlob(blobs: readonly string[]): Promise<ReadonlyMap<string, readonly { readonly email: Email; readonly seen: number }[]>> {
    const rows = await this.writer.all(`SELECT ${COLUMNS}, m.seen FROM message m WHERE m.blob <> '' AND m.blob IN (SELECT value FROM json_each(?)) ORDER BY m.pk`, [JSON.stringify(blobs)]);
    const found = new Map<string, { readonly email: Email; readonly seen: number }[]>();
    for (const row of rows) {
      const email = emailOf(row);
      if (email === undefined) continue;
      found.set(String(row.blob), [...(found.get(String(row.blob)) ?? []), { email, seen: Number(row.seen) }]);
    }
    return found;
  }

  /** Messages that this reconciliation did not see yet, newest first. */
  async unseen(pass: number, count: number): Promise<readonly string[]> {
    return (await this.writer.all("SELECT id FROM message WHERE seen < ? ORDER BY pk DESC LIMIT ?", [pass, count])).map(({ id }) => String(id));
  }

  async countIn(mailboxId: string): Promise<number> {
    const [row] = await this.writer.all("SELECT count(*) AS n FROM place WHERE mailbox = (SELECT n FROM mailbox WHERE id = ?)", [mailboxId]);
    return Number(row?.n ?? 0);
  }

  /** The second of the oldest message of each folder. */
  async oldest(): Promise<ReadonlyMap<string, number>> {
    const rows = await this.writer.all("SELECT b.id, (SELECT min(p.pk) FROM place p WHERE p.mailbox = b.n) AS pk FROM mailbox b");
    return new Map(rows.flatMap(({ id, pk }) => (pk === null ? [] : [[String(id), Math.floor(Number(pk) / PER_SECOND)] as const])));
  }

  /** Whole conversations with nothing in the `whole` folder, nor newer than `floor` in any other. */
  async outside(whole: string | undefined, floor: number, count: number): Promise<readonly (readonly string[])[]> {
    const rows = await this.writer.all(
      `SELECT json_group_array(m.id) AS ids FROM message m WHERE m.thread IN (
         SELECT o.thread FROM message o WHERE o.pk < ? AND NOT EXISTS (
           SELECT 1 FROM message w JOIN place p ON p.pk = w.pk WHERE w.thread = o.thread AND (w.pk >= ? OR p.mailbox = (SELECT n FROM mailbox WHERE id = ?)))
         GROUP BY o.thread LIMIT ?) GROUP BY m.thread`,
      [floor * PER_SECOND, floor * PER_SECOND, whole ?? null, count],
    );
    return rows.map(({ ids }) => JSON.parse(String(ids)) as string[]);
  }

  async meta(key: string): Promise<string | undefined> {
    const [row] = await this.writer.all("SELECT value FROM meta WHERE key = ?", [key]);
    return row === undefined ? undefined : String(row.value);
  }

  // -------------------------------------------------------------------------
  // reading
  // -------------------------------------------------------------------------

  async mailboxes(): Promise<readonly Mailbox[]> {
    const rows = await this.reader.all("SELECT data FROM mailbox WHERE data <> '{}' ORDER BY n");
    return rows.map(({ data }) => JSON.parse(String(data)) as Mailbox);
  }

  /** The next conversations of a walk, newest first. */
  async page(walk: Walk, below: Below | undefined, count: number): Promise<readonly Conversation[]> {
    const from = await this.numberOf(below);
    const [sql, params] = walkQuestion(walk, from, count);
    const found = (await this.reader.all(sql, params)).map(({ pk, thread }) => ({ pk: Number(pk), thread: String(thread) }));
    return this.conversationsAt(found);
  }

  /**
   * The same page with what was done here painted on it, in its place: a conversation may have
   * left this walk, have come into it, or have an older message that stands for it now.
   */
  async pageOver(walk: Walk, below: Below | number | undefined, count: number, over: Over | undefined): Promise<PageOver> {
    const from = await this.numberOf(below);
    // First what was touched: a change that comes in between both questions is told, and this is read again.
    const touched = await this.touched(walk, over);
    const [sql, params] = walkQuestion(walk, from, count);
    const found = (await this.reader.all(sql, params)).map(({ pk, thread }) => ({ pk: Number(pk), thread: String(thread) }));
    const last = found.length < count ? -1 : (found.at(-1)?.pk ?? -1);
    const painted = [...touched.values()].flatMap((one) => (one === undefined || one.pk >= from || one.pk < last ? [] : [one]));
    const others = found.filter(({ thread }) => !touched.has(thread));
    const read = await this.conversationsAt(others);
    const pks = new Map(others.map(({ pk, thread }) => [thread, pk]));
    const conversations = [...painted, ...read.map((conversation) => ({ pk: pks.get(threadOf(conversation.latest)) ?? 0, conversation }))]
      .sort((a, b) => b.pk - a.pk)
      .map(({ conversation }) => conversation);
    return { conversations, read: found.length, next: found.at(-1)?.pk };
  }

  /** The conversations that what was done here is about, as this walk shows them now, by their id. Undefined: not in it. */
  private async touched(walk: Walk, over: Over | undefined): Promise<ReadonlyMap<string, { readonly pk: number; readonly conversation: Conversation } | undefined>> {
    if (over === undefined || over.ids.length === 0) return new Map();
    return new Map(
      [...(await this.members(await this.threadsOf(over.ids)))].map(([thread, members]) => {
        const all = members.map(({ pk, email }) => ({ pk, email: over.paint(email) }));
        const stands = all.findLast(({ email }) => isInWalk(walk, email));
        return [thread, stands === undefined ? undefined : { pk: stands.pk, conversation: { latest: stands.email, messages: all.map(({ email }) => email) } }];
      }),
    );
  }

  // -------------------------------------------------------------------------
  // searching (question.ts)
  // -------------------------------------------------------------------------

  /**
   * The next conversations with a message that answers the question: the newest of those stands
   * for each one. As in {@link pageOver}, what was done here is on them.
   */
  async search({ branches }: Question, below: Below | number | undefined, count: number, over?: Over): Promise<Found> {
    const from = await this.numberOf(below);
    const touched = await this.touchedBy(branches, over);
    const walks = await Promise.all(branches.map((branch) => this.walk(branch, from, count)));
    // A walk that did not get to its end says nothing of what is under its last one.
    const last = Math.max(-1, ...walks.map((pks) => (pks.length < count ? -1 : (pks.at(-1) ?? -1))));
    const pks = [...new Set(walks.flat())].filter((pk) => pk >= last).sort((a, b) => b - a);
    const threads = await this.threadsAt(pks);
    const found = new Map<string, number>();
    for (const pk of pks) {
      const thread = threads.get(pk);
      if (thread !== undefined && !found.has(thread) && !touched.has(thread)) found.set(thread, pk);
    }
    // Those that a newer message already brought, in a page before this one.
    if (below !== undefined) for (const thread of await this.foundAbove(branches, [...found.keys()], from)) found.delete(thread);
    const read = await this.conversationsAt([...found].map(([thread, pk]) => ({ pk, thread })));
    const painted = [...touched.values()].flatMap((one) => (one === undefined || one.pk >= from || one.pk < last ? [] : [one]));
    const conversations = [...painted, ...read.map((conversation) => ({ pk: found.get(threadOf(conversation.latest)) ?? 0, conversation }))]
      .sort((a, b) => b.pk - a.pk)
      .map(({ conversation }) => conversation);
    return { conversations, read: pks.length, next: last < 0 ? undefined : last, more: last >= 0 };
  }

  private async walk(branch: Branch, below: number, count: number, among?: readonly number[]): Promise<readonly number[]> {
    if (among?.length === 0) return [];
    const question = walkOfBranch(branch, below, count, among);
    return question === undefined ? [] : (await this.reader.all(...question)).map(({ pk }) => Number(pk));
  }

  private async threadsAt(pks: readonly number[]): Promise<ReadonlyMap<number, string>> {
    const rows = await this.reader.all("SELECT pk, thread FROM message WHERE pk IN (SELECT value FROM json_each(?))", [JSON.stringify(pks)]);
    return new Map(rows.map(({ pk, thread }) => [Number(pk), String(thread)]));
  }

  /** Which of these conversations have an answer at this number or above it. */
  private async foundAbove(branches: readonly Branch[], threads: readonly string[], from: number): Promise<ReadonlySet<string>> {
    const rows = await this.reader.all("SELECT pk, thread FROM message WHERE thread IN (SELECT value FROM json_each(?)) AND pk >= ?", [JSON.stringify(threads), from]);
    if (rows.length === 0) return new Set();
    const pks = rows.map(({ pk }) => Number(pk));
    const above = new Set((await Promise.all(branches.map((branch) => this.walk(branch, Number.MAX_SAFE_INTEGER, pks.length, pks)))).flat());
    return new Set(rows.flatMap(({ pk, thread }) => (above.has(Number(pk)) ? [String(thread)] : [])));
  }

  /** As {@link touched}, for a search. Words do not change with what is done; where they are, and everything else, does. */
  private async touchedBy(branches: readonly Branch[], over: Over | undefined): Promise<ReadonlyMap<string, { readonly pk: number; readonly conversation: Conversation } | undefined>> {
    if (over === undefined || over.ids.length === 0) return new Map();
    const conversations = await this.members(await this.threadsOf(over.ids));
    const pks = [...conversations.values()].flatMap((members) => members.map(({ pk }) => pk));
    const having = await Promise.all(
      branches.map(async (branch) => ({ branch, pks: branch.words === undefined ? undefined : new Set(await this.walk(wordsOnly(branch), Number.MAX_SAFE_INTEGER, pks.length, pks)) })),
    );
    return new Map(
      [...conversations].map(([thread, members]) => {
        const all = members.map(({ pk, email }) => ({ pk, email: over.paint(email) }));
        const stands = all.findLast(({ pk, email }) => having.some(({ branch, pks: some }) => isInBranch(branch, email, Math.floor(pk / PER_SECOND), some?.has(pk) ?? true)));
        return [thread, stands === undefined ? undefined : { pk: stands.pk, conversation: { latest: stands.email, messages: all.map(({ email }) => email) } }];
      }),
    );
  }

  /** Those that answer the question with what was done here, for a list that comes from somewhere else. */
  async broughtBy({ branches }: Question, over: Over): Promise<readonly Conversation[]> {
    return [...(await this.touchedBy(branches, over)).values()].flatMap((one) => one?.conversation ?? []);
  }

  /**
   * From when on the text of every message is here: null for all of them, undefined when the
   * newest does not have it. Of the others there is the beginning.
   */
  textSince(): Promise<number | null | undefined> {
    const stamp = `${this.changes} ${this.contents.changes}`;
    if (this.texts?.stamp !== stamp) {
      const since = this.lookForTexts();
      const texts = (this.texts = { stamp, since });
      since.catch(() => {
        if (this.texts === texts) this.texts = undefined;
      });
    }
    return this.texts.since;
  }

  private async lookForTexts(): Promise<number | null | undefined> {
    const [missing] = await this.contents.missing(0, new Set(), 1);
    if (missing === undefined) return null;
    const [row] = await this.reader.all("SELECT max(pk) >> 20 AS second FROM message");
    return Number(row?.second ?? 0) > missing.second ? missing.second + 1 : undefined;
  }

  /** Those that are in this walk with what was done here, for a list that comes from somewhere else. */
  async brought(walk: Walk, over: Over): Promise<readonly Conversation[]> {
    return [...(await this.touched(walk, over)).values()].flatMap((one) => one?.conversation ?? []);
  }

  private async threadsOf(ids: readonly string[]): Promise<readonly string[]> {
    const rows = await this.reader.all("SELECT DISTINCT thread FROM message WHERE id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)]);
    return rows.map(({ thread }) => String(thread));
  }

  private async conversationsAt(found: readonly { readonly pk: number; readonly thread: string }[]): Promise<readonly Conversation[]> {
    if (found.length === 0) return [];
    const messages = await this.members(found.map(({ thread }) => thread));
    const pages = found.flatMap(({ pk, thread }) => {
      const all = messages.get(thread) ?? [];
      // Between both questions a change may have come in. The next page has it.
      const latest = all.find((one) => one.pk === pk)?.email;
      return latest === undefined ? [] : [{ latest, messages: all.map(({ email }) => email) }];
    });
    // An unread row names what it brings, as those of the server do (state/mailStore.ts).
    const named = await this.contents.attachments(
      pages.flatMap(({ latest: { hasAttachment, keywords, blobId } }) => (hasAttachment === true && keywords?.$seen !== true ? (blobId ?? []) : [])),
    );
    if (named.size === 0) return pages;
    return pages.map(({ latest, messages: all }) => {
      const attachments = latest.keywords?.$seen === true ? undefined : named.get(latest.blobId ?? "");
      if (attachments === undefined) return { latest, messages: all };
      const whole = { ...latest, attachments };
      return { latest: whole, messages: all.map((email) => (email === latest ? whole : email)) };
    });
  }

  /** Without that message any more, from the end of its second: something may be said twice, and nothing is left out. */
  private async numberOf(below: Below | number | undefined): Promise<number> {
    if (below === undefined) return Number.MAX_SAFE_INTEGER;
    if (typeof below === "number") return below;
    const [row] = await this.reader.all("SELECT pk FROM message WHERE id = ?", [below.id]);
    return row === undefined ? (secondOf(below.receivedAt) + 1) * PER_SECOND : Number(row.pk);
  }

  /** The messages of these conversations, oldest first. */
  private async members(threads: readonly string[]): Promise<ReadonlyMap<string, readonly Member[]>> {
    const rows = await this.reader.all(
      `SELECT ${COLUMNS} FROM message m WHERE m.thread IN (SELECT value FROM json_each(?)) ORDER BY m.thread, m.pk`,
      [JSON.stringify(threads)],
    );
    const all = new Map<string, Member[]>();
    for (const row of rows) {
      const email = emailOf(row);
      // One that does not parse is passed over, and holds up none of the others.
      if (email === undefined) continue;
      const thread = String(row.thread);
      const list = all.get(thread);
      if (list === undefined) all.set(thread, [{ pk: Number(row.pk), email }]);
      else list.push({ pk: Number(row.pk), email });
    }
    return all;
  }

  /** The whole conversation of a message, oldest first. Empty: it is not here. */
  async conversationOf(id: string): Promise<readonly Email[]> {
    const [row] = await this.reader.all("SELECT thread FROM message WHERE id = ?", [id]);
    return row === undefined ? [] : this.conversation(String(row.thread));
  }

  async conversation(thread: string): Promise<readonly Email[]> {
    return ((await this.members([thread])).get(thread) ?? []).map(({ email }) => email);
  }
}

interface Member {
  readonly pk: number;
  readonly email: Email;
}

/** The same as {@link WALKS} says, of one message. */
export function isInWalk(walk: Walk, { mailboxIds = {}, keywords = {} }: Pick<Email, "mailboxIds" | "keywords">): boolean {
  if (walk.kind === "folder") return mailboxIds[walk.mailboxId] === true;
  if (walk.kind === "keyword" && keywords[walk.keyword] !== true) return false;
  if (walk.kind === "keyword" && walk.mailboxId !== undefined) return mailboxIds[walk.mailboxId] === true;
  const places = Object.keys(mailboxIds).filter((id) => mailboxIds[id] === true);
  return places.length > 0 && !places.some((id) => walk.hidden.includes(id));
}

function walkQuestion(walk: Walk, from: number, count: number): [string, (string | number)[]] {
  switch (walk.kind) {
    case "folder":
      return numbered(WALKS.folder, [from, walk.mailboxId, count]);
    case "keyword":
      return walk.mailboxId === undefined
        ? numbered(WALKS.keyword, [from, JSON.stringify(walk.hidden), count, walk.keyword])
        : numbered(WALKS.keywordIn, [from, walk.mailboxId, count, walk.keyword]);
    case "all":
      return numbered(WALKS.all, [from, JSON.stringify(walk.hidden), count]);
  }
}

/** Not every library binds by number: each mark gets its value, as many times as it is there. */
export function numbered(sql: string, params: readonly (string | number)[]): [string, (string | number)[]] {
  const values: (string | number)[] = [];
  const text = sql.replace(/\?(\d)/g, (_mark, which: string) => {
    values.push(params[Number(which) - 1] ?? "");
    return "?";
  });
  return [text, values];
}

export const threadOf = (email: Pick<Email, "id" | "threadId">): string => email.threadId ?? email.id;

/** An id that names other bytes, or another date, is another message, and takes nothing of the one there was. */
export const isSame = ({ blob, second }: Known, { blobId, receivedAt }: Pick<Email, "blobId" | "receivedAt">): boolean =>
  (blob === "" || blobId === undefined || blob === blobId) && second === secondOf(receivedAt);

function mailboxCommands(mailboxes: readonly Mailbox[]): readonly Command[] {
  const ids = JSON.stringify(mailboxes.map(({ id }) => id));
  const left = "(SELECT n FROM mailbox WHERE id NOT IN (SELECT value FROM json_each(?)))";
  return [
    [`DELETE FROM place WHERE mailbox IN ${left}`, [ids]],
    [`DELETE FROM convo WHERE mailbox IN ${left}`, [ids]],
    ["DELETE FROM mailbox WHERE id NOT IN (SELECT value FROM json_each(?))", [ids]],
    [
      `INSERT INTO mailbox (id, role, data) SELECT value->>'id', value->>'role', value FROM json_each(?) WHERE true
       ON CONFLICT (id) DO UPDATE SET role = excluded.role, data = excluded.data`,
      [JSON.stringify(mailboxes)],
    ],
  ];
}

/** Two folders may have changed ids with each other: meanwhile none has its own, but one that no server gives. */
function renameCommands(renamed: ReadonlyMap<string, string>): readonly Command[] {
  const pairs = JSON.stringify([...renamed]);
  return [
    ["UPDATE mailbox SET id = ' ' || id"],
    ["UPDATE mailbox SET id = (SELECT value->>1 FROM json_each(?) WHERE ' ' || (value->>0) = mailbox.id) WHERE id IN (SELECT ' ' || (value->>0) FROM json_each(?))", [pairs, pairs]],
  ];
}

function flagsOf(keywords: Email["keywords"] = {}): number {
  let flags = 0;
  for (const [keyword, bit] of Object.entries(KEYWORD_FLAGS)) if (keywords[keyword] === true) flags |= bit;
  return flags;
}

function columnsOf(email: Email, pk: number): readonly unknown[] {
  const { id, blobId, threadId, mailboxIds: _places, keywords, from, subject, preview, hasAttachment, receivedAt, ...others } = email;
  const flags = (hasAttachment === true ? HAS_ATTACHMENT : 0) | flagsOf(keywords);
  const [first] = from ?? [];
  const rest = {
    ...others,
    ...(threadId === undefined ? { ownThread: true } : {}),
    // What the columns cannot say.
    ...(receivedAt === dateOf(pk) ? {} : { receivedAt }),
    ...((from ?? []).length === 1 ? {} : { from: from ?? null }),
  };
  return [pk, id, blobId ?? "", threadOf(email), flags, first?.name ?? null, first?.email ?? null, subject ?? null, preview ?? null, JSON.stringify(rest)];
}

function emailOf(row: Row): Email | undefined {
  try {
    const { ownThread, ...rest } = JSON.parse(String(row.rest)) as Partial<Email> & { readonly ownThread?: true };
    const flags = Number(row.flags);
    // Not one by one: "__proto__" would be the prototype, and not a keyword.
    const keywords = Object.fromEntries([...Object.entries(KEYWORD_FLAGS).flatMap(([keyword, bit]) => ((flags & bit) === 0 ? [] : keyword)), ...(JSON.parse(String(row.labels)) as string[])].map((keyword) => [keyword, true]));
    return {
      receivedAt: dateOf(Number(row.pk)),
      from: [{ name: row.from_name as string | null, email: String(row.from_email) }],
      ...rest,
      id: String(row.id),
      ...(row.blob === "" ? {} : { blobId: String(row.blob) }),
      ...(ownThread === true ? {} : { threadId: String(row.thread) }),
      mailboxIds: Object.fromEntries((JSON.parse(String(row.places)) as string[]).map((id) => [id, true])),
      keywords,
      subject: row.subject as string | null,
      preview: String(row.preview ?? ""),
      hasAttachment: (flags & HAS_ATTACHMENT) !== 0,
    };
  } catch {
    return undefined;
  }
}
