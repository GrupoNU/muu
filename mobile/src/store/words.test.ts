/** @jest-environment node */
import type { Email, Mailbox } from "@muu/core/mail/types";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { openDatabase, type Connection } from "./db";
import { MailRows, prepareMail } from "./mail";
import { questionOf } from "./question";
import { FORGET_BY, FORGET_EVERY } from "./words";

let folder: string;
let connection: Connection;
let reader: Connection;
let rows: MailRows;
const NOW = Date.parse("2026-12-30T12:00:00Z") / 1000;
const PLENTY = { now: NOW, used: 0, most: 10_000_000 };

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "muu-words-"));
  const open = () => openDatabase(nodeDriver(), { folder, key: "cd".repeat(32), kind: "mail" });
  connection = await open();
  reader = await open();
  await prepareMail(connection);
  rows = new MailRows(connection, reader);
  const mailbox = (id: string, role: string | null) => ({ id, name: id, role }) as unknown as Mailbox;
  await rows.setMailboxes([mailbox("inbox", "inbox"), mailbox("spam", "junk"), mailbox("trash", "trash"), mailbox("old", null)]);
  await rows.contents.setPolicy("1");
});
afterEach(async () => {
  await reader.close();
  await connection.close();
  rmSync(folder, { recursive: true, force: true });
});

const row = (id: string, change: Partial<Email> = {}): Email => ({
  id, blobId: `b-${id}`, threadId: `t-${id}`, mailboxIds: { inbox: true }, keywords: {}, receivedAt: new Date((NOW - 60) * 1000).toISOString().replace(".000Z", "Z"),
  from: [{ name: "Bea", email: "bea@example.org" }], to: [{ name: "Leo Peña", email: "leo@example.net" }], subject: `Hola ${id}`, preview: `principio ${id}`, hasAttachment: false, size: 100, ...change,
});
const whole = (email: Email, text: string): Email => ({
  ...email, textBody: [{ partId: "1", type: "text/html" } as never], bodyValues: { "1": { value: `<p>${text}</p>`, isEncodingProblem: false, isTruncated: false } }, attachments: [],
});
const keep = (email: Email, text: string, options = PLENTY): Promise<void> => rows.contents.keep([whole(email, text)], "1", options);
/** The messages that have this word. */
const find = async (word: string): Promise<readonly string[]> =>
  (await reader.all("SELECT m.id FROM words JOIN message m ON m.pk = words.rowid WHERE words MATCH ? ORDER BY m.id", [word])).map(({ id }) => String(id));
/** How many rows the index has: one for each message that can be found. */
const count = async (): Promise<number> => Number((await reader.all("SELECT count(*) AS n FROM words_docsize"))[0]?.n);
const isInFile = (word: string): boolean =>
  ["mail.db", "mail.db-wal"].some((name) => existsSync(join(folder, name)) && readFileSync(join(folder, name)).includes(word));
async function forget(now = NOW): Promise<number> {
  let steps = 0;
  while (await rows.forgetWords(now)) steps += 1;
  return steps;
}

it("finds a message by its subject, its people and its preview, and by its whole text once it is here", async () => {
  await rows.write({ emails: [row("m1"), row("m2", { from: [{ name: "Ana", email: "ana@example.com" }, { name: null, email: "eva@example.com" }], subject: null })] });
  for (const [word, ids] of [["hola", ["m1"]], ["bea", ["m1"]], ["pena", ["m1", "m2"]], ["eva", ["m2"]], ["principio", ["m1", "m2"]], ["zorzal", []]] as const) expect([word, await find(word)]).toEqual([word, ids]);
  await keep(row("m1"), "principio m1 y al final un <b>zor</b>zal");
  expect(await find("zorzal")).toEqual(["m1"]);
  expect(await find("hola")).toEqual(["m1"]);
  expect(await count()).toBe(2);
});

it("does not lose the text when the message is written again, nor when its text came first", async () => {
  await rows.write({ emails: [row("m1")] });
  await keep(row("m1"), "zorzal");
  await rows.write({ emails: [row("m1", { keywords: { $seen: true } })] });
  expect(await find("zorzal")).toEqual(["m1"]);
  // Another message with the same bytes, as after another epoch.
  await rows.write({ emails: [row("m9", { blobId: "b-m1" })], gone: ["m1"] });
  expect(await find("zorzal")).toEqual(["m9"]);
  expect(await count()).toBe(1);
});

it("a text that leaves takes its words with it, and the message is found by its preview", async () => {
  await rows.write({ emails: [row("m1"), row("m2")] });
  await keep(row("m1"), "zorzal");
  await rows.contents.drop(["b-m1"]);
  expect(await find("zorzal")).toEqual([]);
  expect(await find("principio")).toEqual(["m1", "m2"]);
  // The same when it is put out by another one.
  await keep(row("m1"), "zorzal");
  await keep(row("m2"), "calandria", { ...PLENTY, now: NOW, used: NOW, most: 400 });
  expect(await find("zorzal OR calandria")).toEqual(["m2"]);
  expect(await find("principio")).toEqual(["m1"]);
});

it.each(["whole", "light"] as const)("a message that goes to Spam has nothing in the index, and has it again when it comes back (%s)", async (how) => {
  const [email] = [row("m1")];
  const move = (to: string) => rows.write({ [how === "light" ? "light" : "emails"]: [{ ...email, mailboxIds: { [to]: true } }] });
  await rows.write({ emails: [email, row("m2", { mailboxIds: { spam: true } })] });
  await keep(email, "zorzal");
  expect(await count()).toBe(1);
  await move("spam");
  expect(await count()).toBe(0);
  await move("spam");
  await move("old");
  expect(await find("zorzal hola")).toEqual(["m1"]);
  await move("trash");
  expect(await find("zorzal")).toEqual(["m1"]);
  expect(await count()).toBe(1);
});

describe("a folder", () => {
  const box = (id: string, role: string | null) => ({ id, name: id, role }) as unknown as Mailbox;
  const INBOX = box("inbox", "inbox");
  const JUNK = box("spam", "junk");
  const anywhere = questionOf({ operator: "AND", conditions: [{ text: "zorzal" }, { inMailboxOtherThan: [] }] }, { hidden: [], junk: "old" });
  const follow = async (): Promise<number> => {
    let steps = 0;
    while (await rows.followFolders()) steps += 1;
    return steps;
  };
  const isLeft = async (): Promise<boolean> => (await rows.meta("wordsLeft")) !== undefined;

  it("that becomes Spam takes the words of its mail out, and from the first moment none is found by them", async () => {
    const email = row("m1", { mailboxIds: { old: true }, subject: "zorzal" });
    await rows.write({ emails: [email, row("m2")] });
    await rows.setMailboxes([INBOX, box("old", "junk")]);
    expect((await rows.search(anywhere, undefined, 9)).conversations).toEqual([]);
    expect(await follow()).toBe(1);
    expect([await find("zorzal"), await count(), await isLeft()]).toEqual([[], 1, true]);
    // And when it is no Spam any more, they are back.
    await rows.setMailboxes([INBOX, box("old", null)]);
    await follow();
    expect([await find("zorzal"), await count()]).toEqual([["m1"], 2]);
  });

  it("that arrives later than its mail", async () => {
    await rows.write({ emails: [row("m1", { mailboxIds: { new: true } })] });
    expect(await count()).toBe(1);
    await rows.setMailboxes([INBOX, box("new", "junk")]);
    await follow();
    expect([await count(), await isLeft()]).toEqual([0, true]);
  });

  it("that goes away, with mail that is nowhere else", async () => {
    await rows.write({ emails: [row("m1", { mailboxIds: { old: true } }), row("m2", { mailboxIds: { old: true, inbox: true } })] });
    await rows.setMailboxes([INBOX, JUNK]);
    await follow();
    expect([await find("principio"), await count(), await isLeft()]).toEqual([["m2"], 1, true]);
  });

  it("that has another id and is the same, or another name, changes nothing", async () => {
    await rows.write({ emails: [row("m1", { mailboxIds: { old: true } }), row("m2", { mailboxIds: { spam: true } })] });
    await rows.write({ renamed: new Map([["old", "older"], ["spam", "junk2"]]), mailboxes: [INBOX, box("older", null), box("junk2", "junk")] });
    expect([await follow(), await count(), await isLeft()]).toEqual([0, 1, false]);
  });

  it("with much mail is followed some at a time, also after a cut, and two folders at once", async () => {
    const many = Array.from({ length: 700 }, (_, n) => row(`o${n}`, { mailboxIds: { [n % 2 === 0 ? "old" : "older"]: true } }));
    await rows.setMailboxes([INBOX, box("old", null), box("older", null)]);
    await rows.write({ emails: many });
    await rows.setMailboxes([INBOX, box("old", "junk"), box("older", null)]);
    await rows.setMailboxes([INBOX, box("old", "junk"), box("older", "junk")]);
    expect(await rows.followFolders()).toBe(true);
    expect(await count()).toBeGreaterThan(0);
    rows = new MailRows(connection, reader);
    expect(await follow()).toBeGreaterThan(1);
    expect(await count()).toBe(0);
    expect(await rows.followFolders()).toBe(false);
  });
});

describe("what left is not in the file", () => {
  // Nothing else begins with these letters: the index would write only the end of the word.
  const SUBJECT = "xqsubjectword";
  const TEXT = "wktextword";
  const others = Array.from({ length: 300 }, (_, n) => row(`o${n}`, { subject: `palabra${n} otra${n * 7}`, preview: `mas${n * 13} texto${n}` }));

  beforeEach(async () => {
    await rows.write({ emails: [...others.slice(0, 100), row("m1", { subject: SUBJECT })] });
    await keep(row("m1", { subject: SUBJECT }), TEXT);
    for (let n = 100; n < 300; n += 20) await rows.write({ emails: others.slice(n, n + 20) });
    await connection.all("PRAGMA wal_checkpoint(TRUNCATE)");
    expect([isInFile(SUBJECT), isInFile(TEXT)]).toEqual([true, true]);
  });

  it("a message that was erased", async () => {
    await rows.write({ gone: ["m1"] });
    await rows.contents.drop(await rows.contents.stale(0, 9));
    // It cannot be found, and it is still there.
    expect(await find(TEXT)).toEqual([]);
    await connection.all("PRAGMA wal_checkpoint(TRUNCATE)");
    expect([isInFile(SUBJECT), isInFile(TEXT)]).toEqual([true, true]);
    expect(await forget()).toBeGreaterThan(0);
    expect([isInFile(SUBJECT), isInFile(TEXT)]).toEqual([false, false]);
    expect(await find("palabra7")).toEqual(["o7"]);
    expect(await count()).toBe(300);
  });

  it("one that went to Spam, and only its row says what it was", async () => {
    await rows.write({ light: [{ ...row("m1"), mailboxIds: { spam: true } }] });
    await rows.contents.drop(await rows.contents.stale(0, 9));
    await forget();
    expect(isInFile(TEXT)).toBe(false);
    await connection.all("DELETE FROM message WHERE id = 'm1'");
    await connection.all("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(isInFile(SUBJECT)).toBe(false);
  });

  it("a text", async () => {
    await rows.contents.drop(["b-m1"]);
    await forget();
    expect([isInFile(SUBJECT), isInFile(TEXT)]).toEqual([true, false]);
  });

  it("goes on where it was when something is written in between, and after it was cut", async () => {
    await rows.write({ gone: ["m1"] });
    await rows.contents.drop(["b-m1"]);
    expect(await rows.forgetWords(NOW)).toBe(true);
    await rows.write({ emails: [row("n1", { subject: "nueva" })], gone: ["o3"] });
    // The app was closed: nobody remembers that it had begun.
    rows = new MailRows(connection, reader);
    await forget();
    expect([isInFile(SUBJECT), isInFile(TEXT)]).toEqual([false, false]);
    expect(await find("nueva")).toEqual(["n1"]);
    expect(await find("palabra3")).toEqual([]);
    expect(await count()).toBe(300);
  });

  it("is not done again for nothing, nor all day long", async () => {
    expect(await forget()).toBe(0);
    await rows.write({ gone: ["m1"] });
    expect(await forget()).toBeGreaterThan(0);
    await rows.write({ gone: ["o1"], why: "age" });
    expect(await forget(NOW + FORGET_EVERY - 1)).toBe(0);
    expect(await forget(NOW + FORGET_EVERY)).toBeGreaterThan(0);
    expect(await forget(NOW + 9 * FORGET_EVERY)).toBe(0);
  });

  it("waits an hour for what was erased for good, and not six, and for a quiet moment", async () => {
    await rows.write({ gone: ["o1"], why: "age" });
    await forget();
    await rows.write({ gone: ["o2"] });
    // Whoever empties Trash one by one does not write the index each time.
    expect(await forget(NOW + 3_599)).toBe(0);
    expect(await rows.forgetWords(NOW + 3_600, false)).toBe(false);
    expect(await forget(NOW + 3_600)).toBeGreaterThan(0);
    // One that was in Spam had no words any more: what it left in the file goes with it.
    await rows.write({ light: [{ ...row("m1"), mailboxIds: { spam: true } }] });
    expect(await forget(NOW + 2 * 3_600)).toBe(0);
    await rows.write({ gone: ["m1"] });
    expect(await forget(NOW + 2 * 3_600)).toBeGreaterThan(0);
    // And it does not go on being urgent.
    await rows.write({ gone: ["o3"], why: "age" });
    expect(await forget(NOW + 3 * 3_600)).toBe(0);
  });

  it("waits for a quiet moment for a day of use, and no more; and one that began does not wait", async () => {
    // So that it takes more than one step.
    await rows.write({ emails: Array.from({ length: 4_000 }, (_, n) => row(`p${n}`, { subject: `v${(n * 7_919) % 99_991}`, preview: `z${(n * 104_729) % 999_983} y${(n * 1_299_709) % 9_999_991}` })) });
    await rows.write({ gone: ["m1"] });
    expect(await rows.forgetWords(NOW, false)).toBe(false);
    expect(await rows.forgetWords(NOW + FORGET_BY - 1, false)).toBe(false);
    // The app is closed in between: the day is the same one.
    rows = new MailRows(connection, reader);
    expect(await rows.forgetWords(NOW + FORGET_BY, false)).toBe(true);
    expect(await rows.forgetWords(NOW + FORGET_BY + 1, false)).toBe(true);
    while (await rows.forgetWords(NOW + FORGET_BY + 1, false));
    expect(await rows.meta("wordsLeft")).toBeUndefined();
    // The next one has a day of its own.
    await rows.write({ gone: ["o1"] });
    expect(await rows.forgetWords(NOW + 2 * FORGET_BY, false)).toBe(false);
  });

  it("what leaves while it is being done waits for the next time, and is not forgotten", async () => {
    await rows.write({ gone: ["o5"] });
    expect(await rows.forgetWords(NOW)).toBe(true);
    await rows.write({ gone: ["m1"], why: "age" });
    await rows.contents.drop(["b-m1"]);
    await forget();
    expect(await rows.meta("wordsLeft")).toBeDefined();
    await forget(NOW + FORGET_EVERY);
    expect(await rows.meta("wordsLeft")).toBeUndefined();
    expect([isInFile(SUBJECT), isInFile(TEXT)]).toEqual([false, false]);
  });
});
