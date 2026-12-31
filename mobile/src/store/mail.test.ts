import type { Email, Mailbox } from "@muu/core/mail/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { randomOf } from "../test/mailServer";
import { openDatabase, StoreError, type Connection } from "./db";
import { MailRows, numbered, prepareMail, secondOf, WALKS, type Conversation, type Over, type Walk } from "./mail";

const KEY = "cd".repeat(32);
let folder: string;
let connection: Connection;
let rows: MailRows;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "muu-mail-"));
  connection = await openDatabase(nodeDriver(), { folder, key: KEY, kind: "mail" });
  await prepareMail(connection);
  rows = new MailRows(connection);
});
afterEach(async () => {
  await connection.close();
  rmSync(folder, { recursive: true, force: true });
});

const START = Date.parse("2026-12-24T12:00:00Z") / 1000;
const at = (second: number): string => new Date((START + second) * 1000).toISOString().replace(".000Z", "Z");
const mail = (id: string, second: number, change: Partial<Email> = {}): Email => ({
  id,
  blobId: `b${id}`,
  threadId: `t${id}`,
  mailboxIds: { inbox: true },
  keywords: {},
  receivedAt: at(second),
  from: [{ name: "Bea", email: "bea@example.org" }],
  to: [{ name: null, email: "ana@example.com" }],
  subject: `Subject ${id}`,
  preview: "Hola",
  hasAttachment: false,
  ...change,
});
const INBOX: Walk = { kind: "folder", mailboxId: "inbox" };
const ids = (page: readonly Conversation[]): readonly string[] => page.map(({ latest }) => latest.id);

it("gives a message back as the server said it", async () => {
  const odd: Email = {
    ...mail("m1", 0),
    keywords: { $seen: true, $flagged: true, $label1: true, "with/slash": true },
    mailboxIds: { inbox: true, other: true },
    from: [{ name: "Bea", email: "bea@example.org" }, { name: null, email: "leo@example.org" }],
    cc: [{ name: "Ñandú", email: "n@example.org" }],
    subject: null,
    sentAt: "2026-12-24T09:00:00-03:00",
    receivedAt: "9999-01-01T00:00:00Z",
    hasAttachment: true,
    size: 1234,
  };
  const { from: _from, blobId: _blob, threadId: _thread, ...bare } = mail("m2", 5);
  await rows.write({ emails: [odd, bare] });
  expect(await rows.conversation("tm1")).toEqual([odd]);
  expect(await rows.conversation("m2")).toEqual([{ ...bare, from: null }]);
});

it("puts in order messages of the same second, thousands of them, and pages leave none out", async () => {
  const many = Array.from({ length: 2_500 }, (_, n) => mail(`m${n}`, 0));
  await rows.write({ emails: many.slice(0, 1_000) });
  await rows.write({ emails: many.slice(1_000) });
  await rows.write({ emails: many.slice(500, 600) });
  const seen: string[] = [];
  for (let page = await rows.page(INBOX, undefined, 200); page.length > 0; page = await rows.page(INBOX, page.at(-1)?.latest, 200)) seen.push(...ids(page));
  expect(seen).toHaveLength(2_500);
  expect(new Set(seen).size).toBe(2_500);
});

it("goes on under a message that moved, or that is not there any more", async () => {
  await rows.write({ emails: [1, 2, 3, 4].map((n) => mail(`m${n}`, n)) });
  const below = mail("m3", 3);
  await rows.write({ emails: [{ ...below, mailboxIds: { archive: true } }] });
  expect(ids(await rows.page(INBOX, below, 9))).toEqual(["m2", "m1"]);
  await rows.write({ gone: ["m3"] });
  expect(ids(await rows.page(INBOX, below, 9))).toEqual(["m2", "m1"]);
});

it("does not take one message for another that has its id", async () => {
  await rows.write({ emails: [mail("m1", 1, { keywords: { $label1: true } })] });
  await rows.write({ emails: [mail("m1", 1, { blobId: "others", threadId: "t9", subject: "Another" })] });
  expect(await rows.conversation("tm1")).toEqual([]);
  expect(await rows.conversation("t9")).toMatchObject([{ subject: "Another", keywords: {} }]);
  expect(await rows.page({ kind: "keyword", keyword: "$label1", hidden: [] }, undefined, 9)).toEqual([]);
});

it("takes a folder away with its places, and keeps the messages that are somewhere else", async () => {
  const mailbox = (id: string) => ({ id, name: id, role: id === "inbox" ? ("inbox" as const) : null }) as never;
  await rows.setMailboxes([mailbox("inbox"), mailbox("old")]);
  await rows.write({ emails: [mail("m1", 1, { mailboxIds: { old: true } }), mail("m2", 2)] });
  await rows.setMailboxes([mailbox("inbox")]);
  expect(await rows.page({ kind: "folder", mailboxId: "old" }, undefined, 9)).toEqual([]);
  expect(ids(await rows.page(INBOX, undefined, 9))).toEqual(["m2"]);
  expect((await rows.mailboxes()).map(({ id }) => id)).toEqual(["inbox"]);
});

it("leaves nothing of a change that was cut", async () => {
  await rows.write({ emails: [mail("m1", 1)] });
  const cut = new MailRows({ ...connection, batch: (commands) => connection.batch([...commands, ["INSERT INTO nowhere VALUES (1)"]]) });
  await expect(cut.write({ emails: [mail("m2", 2)], gone: ["m1"] })).rejects.toThrow();
  expect(ids(await rows.page(INBOX, undefined, 9))).toEqual(["m1"]);
  // And the next one goes on.
  await rows.write({ emails: [mail("m2", 2)] });
  expect(ids(await rows.page(INBOX, undefined, 9))).toEqual(["m2", "m1"]);
});

it("another version of the copy is not read: it is made again", async () => {
  await connection.all("PRAGMA user_version = 7");
  await expect(prepareMail(connection)).rejects.toMatchObject({ trouble: "newer" });
});

it("no page sorts nor goes through a whole table", async () => {
  await rows.write({ emails: [mail("m1", 1)] });
  for (const sql of Object.values(WALKS)) {
    const plan = (await connection.all(...numbered(`EXPLAIN QUERY PLAN ${sql}`, [1, "[]", 1, "x"]))).map(({ detail }) => String(detail));
    expect(plan.filter((step) => /TEMP B-TREE|SCAN (?!json_each)/.test(step))).toEqual([]);
  }
});

/** What the list should say, worked out from all of the messages each time. */
function expected(all: ReadonlyMap<string, Email>, walk: Walk): readonly string[] {
  const visible = (email: Email, hidden: readonly string[]): boolean => {
    const places = Object.keys(email.mailboxIds ?? {});
    return places.length > 0 && !places.some((id) => hidden.includes(id));
  };
  const inWalk = (email: Email): boolean => {
    if (walk.kind === "folder") return email.mailboxIds?.[walk.mailboxId] === true;
    if (walk.kind === "all") return visible(email, walk.hidden);
    return email.keywords?.[walk.keyword] === true && (walk.mailboxId === undefined ? visible(email, walk.hidden) : email.mailboxIds?.[walk.mailboxId] === true);
  };
  const newest = new Map<string, Email>();
  for (const email of all.values()) {
    const other = newest.get(email.threadId ?? "");
    if (inWalk(email) && (other === undefined || secondOf(email.receivedAt) > secondOf(other.receivedAt))) newest.set(email.threadId ?? "", email);
  }
  return [...newest.values()].sort((a, b) => secondOf(b.receivedAt) - secondOf(a.receivedAt)).map(({ id }) => id);
}

it("after any changes the lists say the same as counting everything again", async () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    let state = seed * 7919;
    const random = (most: number): number => (state = (state * 48271) % 2147483647) % most;
    const all = new Map<string, Email>();
    await rows.write({ gone: Array.from({ length: 60 }, (_, n) => `m${n}`) });
    for (let turn = 0; turn < 12; turn += 1) {
      const emails: Email[] = [];
      const gone: string[] = [];
      for (let n = random(8); n >= 0; n -= 1) {
        const number = random(60);
        const id = `m${number}`;
        if (random(6) === 0) gone.push(id);
        else {
          emails.push(
            mail(id, number, {
              threadId: `t${random(5) === 0 ? random(12) : number % 12}`,
              mailboxIds: Object.fromEntries(["inbox", "archive", "trash"].filter(() => random(3) === 0).map((place) => [place, true])),
              keywords: Object.fromEntries(["$seen", "$flagged", "$label1"].filter(() => random(2) === 0).map((keyword) => [keyword, true])),
            }),
          );
        }
      }
      await rows.write({ emails, gone });
      for (const id of gone) all.delete(id);
      for (const email of emails) all.set(email.id, email);
      const walks: Walk[] = [
        INBOX,
        { kind: "all", hidden: ["trash"] },
        { kind: "keyword", keyword: "$label1", hidden: ["trash"] },
        { kind: "keyword", keyword: "$flagged", mailboxId: "inbox", hidden: [] },
      ];
      for (const walk of walks) {
        const said: Conversation[] = [];
        for (let page = await rows.page(walk, undefined, 3); page.length > 0; page = await rows.page(walk, page.at(-1)?.latest, 3)) said.push(...page);
        expect([seed, turn, walk.kind, ids(said)]).toEqual([seed, turn, walk.kind, expected(all, walk)]);
        for (const { latest, messages } of said) expect(messages).toHaveLength([...all.values()].filter(({ threadId }) => threadId === latest.threadId).length);
      }
      const counts = await connection.all("SELECT thread, count, unread, starred FROM convo");
      for (const { thread, count, unread, starred } of counts) {
        const members = [...all.values()].filter(({ threadId }) => threadId === thread);
        const having = (keyword: string): number => members.filter(({ keywords }) => keywords?.[keyword] === true).length;
        expect([count, unread, starred]).toEqual([members.length, members.length - having("$seen"), having("$flagged")]);
      }
    }
  }
}, 60_000);

describe("what the rounds write", () => {
  it("changes folders and keywords of a message, and nothing of its headers nor its words", async () => {
    await rows.write({ emails: [mail("m1", 0, { hasAttachment: true, keywords: { $flagged: true } }), mail("m2", 1)] });
    const { from: _from, to: _to, subject: _subject, preview: _preview, hasAttachment: _has, ...light } = mail("m1", 0, { keywords: { $seen: true, $label1: true }, mailboxIds: { archive: true }, threadId: "tm2" });
    await rows.write({ light: [light], pass: 3 });
    expect(await rows.conversation("tm2")).toEqual([{ ...mail("m1", 0, { hasAttachment: true }), ...light }, mail("m2", 1)]);
    expect(ids(await rows.page(INBOX, undefined, 9))).toEqual(["m2"]);
    expect((await rows.page(INBOX, undefined, 9))[0]?.messages).toHaveLength(2);
    expect(await connection.all("SELECT rowid FROM words WHERE words MATCH 'subject'")).toHaveLength(2);
    expect(await rows.unseen(3, 9)).toEqual(["m2"]);
  });

  it("refuses a part of a message that is not here, or that has other bytes, and does nothing of the rest", async () => {
    await rows.write({ emails: [mail("m1", 0)] });
    for (const light of [mail("m9", 0), mail("m1", 0, { blobId: "other" }), mail("m1", 7)]) {
      await expect(rows.write({ light: [light], gone: ["m1"], meta: { a: "1" } })).rejects.toThrow(StoreError);
    }
    expect(await rows.conversation("tm1")).toEqual([mail("m1", 0)]);
    expect(await rows.meta("a")).toBeUndefined();
  });

  it("follows folders that exchanged their ids, with the mail in them", async () => {
    const folder = (id: string, name: string): Mailbox => ({ id, name, role: null, parentId: null }) as unknown as Mailbox;
    await rows.write({ mailboxes: [folder("a", "Work"), folder("b", "Home"), folder("c", "Old")] });
    await rows.write({ emails: [mail("m1", 0, { mailboxIds: { a: true } }), mail("m2", 1, { mailboxIds: { b: true } }), mail("m3", 2, { mailboxIds: { c: true } })] });
    await rows.write({ renamed: new Map([["a", "b"], ["b", "a"]]), mailboxes: [folder("b", "Work"), folder("a", "Home")] });
    expect(ids(await rows.page({ kind: "folder", mailboxId: "b" }, undefined, 9))).toEqual(["m1"]);
    expect(ids(await rows.page({ kind: "folder", mailboxId: "a" }, undefined, 9))).toEqual(["m2"]);
    expect((await rows.mailboxes()).map(({ name }) => name)).toEqual(["Work", "Home"]);
  });

  it("finds whole conversations that left their window, and none that has something in it", async () => {
    await rows.setMailboxes([]);
    const old = { mailboxIds: { archive: true } };
    await rows.write({
      emails: [
        mail("a1", 0, { ...old, threadId: "a" }), mail("a2", 9, { ...old, threadId: "a" }),
        mail("b1", 0, { ...old, threadId: "b" }), mail("b2", 1, { ...old, threadId: "b" }),
        mail("c1", 0, { ...old, threadId: "c" }), mail("c2", 1, { threadId: "c" }),
      ],
    });
    expect(await rows.outside("inbox", START + 5, 9)).toEqual([["b1", "b2"]]);
    expect(await rows.outside(undefined, START + 5, 9)).toHaveLength(2);
  });
});

describe("with what was done here painted on it", () => {
  const WALK: readonly Walk[] = [
    INBOX,
    { kind: "folder", mailboxId: "archive" },
    { kind: "keyword", keyword: "$flagged", mailboxId: "inbox", hidden: [] },
    { kind: "keyword", keyword: "$label1", hidden: ["trash"] },
    { kind: "all", hidden: ["trash"] },
  ];

  /** Every page, as the list asks for them: from its last row, and passing over a page that shows none. */
  async function list(walk: Walk, count: number, over: Over): Promise<readonly string[]> {
    const seen: string[] = [];
    let below: Parameters<MailRows["pageOver"]>[1];
    for (;;) {
      const { conversations, read, next } = await rows.pageOver(walk, below, count, over);
      seen.push(...conversations.map(({ latest, messages }) => `${latest.id} of ${messages.map(({ id, mailboxIds, keywords }) => [id, ...Object.keys(mailboxIds ?? {}), ...Object.keys(keywords ?? {})].join(" ")).join(", ")}`));
      if (read < count) return seen;
      below = conversations.at(-1)?.latest ?? next;
    }
  }

  it.each(Array.from({ length: 12 }, (_none, seed) => seed))("is what the copy would give with the same written in it, whatever the page (%i)", async (seed) => {
    const random = randomOf(seed);
    const places = ["inbox", "archive", "trash"];
    const some = (keep: number): Record<string, boolean> => Object.fromEntries(["$seen", "$flagged", "$label1"].filter(() => random(10) < keep).map((keyword) => [keyword, true]));
    const all = Array.from({ length: 60 }, (_none, n) => mail(`m${n}`, random(20), { threadId: `t${random(25)}`, mailboxIds: { [places[random(3)]!]: true }, keywords: some(4) }));
    await rows.write({ mailboxes: places.map((id) => ({ id, name: id, role: null, parentId: null }) as unknown as Mailbox), emails: all });
    const changed = new Map(all.filter(() => random(3) === 0).map((email) => [email.id, { ...email, mailboxIds: { [places[random(3)]!]: true }, keywords: some(5) }]));
    const over: Over = { ids: [...changed.keys()], paint: (email) => changed.get(email.id) ?? email };
    const NOTHING: Over = { ids: [], paint: (email) => email };
    const painted = new Map<string, readonly string[]>();
    for (const count of [1, 3, 40]) for (const walk of WALK) painted.set(`${count} ${JSON.stringify(walk)}`, await list(walk, count, over));
    await rows.write({ emails: [...changed.values()] });
    for (const count of [1, 3, 40]) for (const walk of WALK) expect(painted.get(`${count} ${JSON.stringify(walk)}`)).toEqual(await list(walk, 40, NOTHING));
  });
});
