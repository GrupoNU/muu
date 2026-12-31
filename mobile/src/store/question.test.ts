/** @jest-environment node */
import { planFilter } from "@muu/core/mail/searchFilter";
import { isEmptyGroup, parseSearchQuery } from "@muu/core/mail/searchQuery";
import type { Email, Mailbox } from "@muu/core/mail/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { randomOf } from "../test/mailServer";
import { openDatabase, type Connection } from "./db";
import { MailRows, prepareMail, type Conversation, type Over } from "./mail";
import { questionOf, walkOfBranch, wordsIn, type Question } from "./question";

let folder: string;
let connection: Connection;
let rows: MailRows;
const NOW = Date.parse("2026-12-30T12:00:00Z") / 1000;
const mailbox = (id: string, role: string | null) => ({ id, name: id === "spam" ? "Spam" : id, role }) as unknown as Mailbox;
const FOLDERS = [mailbox("inbox", "inbox"), mailbox("spam", "junk"), mailbox("trash", "trash"), mailbox("old", null)];

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "muu-question-"));
  connection = await openDatabase(nodeDriver(), { folder, key: "cd".repeat(32), kind: "mail" });
  await prepareMail(connection);
  rows = new MailRows(connection);
  await rows.setMailboxes(FOLDERS);
  await rows.contents.setPolicy("1");
});
afterEach(async () => {
  await connection.close();
  rmSync(folder, { recursive: true, force: true });
});

const at = (second: number): string => new Date(second * 1000).toISOString().replace(".000Z", "Z");
const mail = (id: string, second: number, change: Partial<Email> = {}): Email => ({
  id, blobId: `b${id}`, threadId: `t${id}`, mailboxIds: { inbox: true }, keywords: {}, receivedAt: at(NOW + second),
  from: [{ name: "Bea", email: "bea@example.org" }], to: [], subject: "", preview: "", hasAttachment: false, size: 100, ...change,
});
const ask = (text: string): Question => {
  const { filter } = planFilter(parseSearchQuery(text, new Date(NOW * 1000)), FOLDERS, { filtersAlone: true });
  if (filter == null) throw new Error(`Not a search: ${text}`);
  return questionOf(filter, { hidden: ["trash", "spam"], junk: "spam" });
};
const ids = (page: readonly Conversation[]): readonly string[] => page.map(({ latest }) => latest.id);
const find = async (text: string): Promise<readonly string[]> => ids((await rows.search(ask(text), undefined, 50)).conversations);

describe("what is typed", () => {
  const SAID: readonly (readonly [text: string, found: boolean])[] = [
    ["reunión", true], ["reunion", true], ["REUNION", true], ["REUNIÓN", true], ["reun", true], ["re", true], ["r", false], ["union", false],
    ["año", true], ["ano", true], ["Pingüino", true], ["pinguino", true], ["Straße", true],
    ["reunión lunes", true], ["lunes reunión", true], ["reunión martes", false],
    ['"reunión del lunes"', true], ['"reunion DEL lunes"', true], ['"lunes del reunión"', false], ['"reun"', false], ['"del lu"', false],
    ["bea", true], ["bea@example.org", true], ["bea@exam", true], ["example.org", true], ["leo@example.org", false], ["from:bea", true], ["from:bea@example.org subject:reunión", true], ['from:"Bea Núñez"', true], ['from:"Núñez org"', false],
    ["b c", false], ["b benefit", false], ["日本", true], ["日", true], ["本", false], ["🦙", false], ["reunión 🦙", true], ["***", false],
    ["reunión - lunes", true], ["cost-benefit", true], ["costbenefit", false],
  ];

  it.each(SAID)("%s", async (text, found) => {
    await rows.write({ emails: [mail("m1", 0, { from: [{ name: "Bea Núñez", email: "bea@example.org" }], subject: "Reunión del lunes de este AÑO", preview: "Pingüino Straße 日本 cost-benefit" })] });
    expect(await find(text)).toEqual(found ? ["m1"] : []);
  });

  it.each([
    '"', '""', '"a', 'a"b', '"a""b"', "*", "a*", "* *", "^a", "a^", "(a", "a)", "()", "{subject}:a", "{subject} : a", "subject : a", "-subject : a", "NEAR(a b)", "a NEAR/2 b", "a AND", "AND", "NOT", "NOT a", "a + b", "+", "a, b",
    "'", "''; DROP TABLE message; --", "a' OR '1'='1", "?", "?1", ":a", "$a", "@a", "\\", "a\\", "%", "_", "a\0b", "\0", '\0"', "\ud800", "a\udc00", "a:b", "words : a", "rowid : 1", "rank", "{pk}", "{pk} a", 'from:"a"b', "from:'", 'label:"', "in:'", "🦙".repeat(100), "a".repeat(40_000), "a ".repeat(200),
  ])("is never part of the question: %j", async (text) => {
    await rows.write({ emails: [mail("m1", 0, { subject: "zorzal" })] });
    const plan = planFilter(parseSearchQuery(text, new Date(NOW * 1000)), FOLDERS, { filtersAlone: true });
    for (const filter of [plan.filter, { text }, { hasKeyword: text }, { inMailbox: text }]) {
      if (filter == null) continue;
      const question = questionOf(filter, { hidden: ["trash", "spam"], junk: "spam" });
      for (const branch of question.branches) expect(walkOfBranch(branch, 1, 1)?.[0] ?? "").not.toContain("DROP");
      expect(ids((await rows.search(question, undefined, 9)).conversations)).toEqual([]);
    }
    expect(await find("zorzal")).toEqual(["m1"]);
  });

  it("a dash before a word leaves it out, as on the server", async () => {
    await rows.write({ emails: [mail("m1", 0, { subject: "uno dos" }), mail("m2", 1, { subject: "uno" })] });
    const said = async (text: string) => ids((await rows.search(questionOf({ text }, { hidden: [], junk: undefined }), undefined, 9)).conversations);
    expect(await said("uno -dos")).toEqual(["m2"]);
    expect(await said("-dos")).toEqual(["m2"]);
    expect(await said("-do")).toEqual(["m2", "m1"]);
    expect(await said('uno -"uno dos"')).toEqual(["m2"]);
    expect(wordsIn("a -b -\"c d\" e-f -")).toEqual({
      all: [{ text: "a", isBeginning: false }, { text: "e-f", isBeginning: true }],
      none: [{ text: "b", isBeginning: false }, { text: "c d", isBeginning: false }],
    });
  });
});

it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])("a label may have the name of something that every object has: %s", async (name) => {
  const keywords = Object.fromEntries([[name, true]]);
  await rows.write({ emails: [mail("m1", 0, { keywords }), mail("m2", 1)] });
  const said = async (filter: Record<string, unknown>) => ids((await rows.search(questionOf(filter, { hidden: [], junk: undefined }), undefined, 9)).conversations);
  expect(await said({ hasKeyword: name })).toEqual(["m1"]);
  expect(await said({ notKeyword: name })).toEqual(["m2"]);
  const [found] = await rows.page({ kind: "keyword", keyword: name, hidden: [] }, undefined, 9);
  expect([found?.latest.id, Object.keys(found?.latest.keywords ?? {})]).toEqual(["m1", [name]]);
});

it("what the phone does not have is said, and never passed over", () => {
  expect(ask("cc:ana uno")).toMatchObject({ branches: [], cannot: ["cc"] });
  expect(ask("uno OR bcc:ana dos")).toMatchObject({ branches: [], cannot: ["bcc"] });
  expect(ask("in:spam uno")).toMatchObject({ branches: [], cannot: ["spam"] });
  expect(ask("in:spam is:unread").cannot).toEqual([]);
  expect(ask("in:anywhere uno")).toMatchObject({ cannot: [], leavesSpamOut: true });
  expect(ask("in:anywhere is:unread").leavesSpamOut).toBe(false);
  expect(questionOf({ header: ["X"] }, { hidden: [], junk: undefined }).cannot).toEqual(["other"]);
});

it("leaves out Spam and Trash, unless it is asked for them", async () => {
  await rows.write({ emails: FOLDERS.map(({ id }, n) => mail(id, n, { mailboxIds: { [id]: true }, subject: "uno" })) });
  expect(await find("uno")).toEqual(["old", "inbox"]);
  expect(await find("in:anywhere uno")).toEqual(["old", "trash", "inbox"]);
  expect(await find("in:trash uno")).toEqual(["trash"]);
  expect(await find("in:spam is:unread")).toEqual(["spam"]);
  expect(await find("is:unread")).toEqual(["old", "inbox"]);
});

it("dates and sizes have the edges of the server's", async () => {
  const day = Date.parse("2026-03-01T00:00:00Z") / 1000 - NOW;
  await rows.write({ emails: [mail("before", day - 1, { size: 99 }), mail("first", day), mail("last", day + 86_399), mail("next", day + 86_400, { size: 101 })] });
  expect(await find("after:2026/03/01 before:2026/03/02")).toEqual(["last", "first"]);
  expect(await find("after:2026/03/02")).toEqual(["next"]);
  expect(await find("bea larger:100")).toEqual(["next", "last", "first"]);
  expect(await find("bea smaller:100")).toEqual(["before"]);
});

it("says from when on it has the text of every message", async () => {
  expect(await rows.textSince()).toBeNull();
  const emails = [1, 2, 3].map((n) => mail(`m${n}`, n));
  await rows.write({ emails });
  expect(await rows.textSince()).toBeUndefined();
  const keep = (email: Email) => rows.contents.keep([{ ...email, bodyValues: {}, textBody: [] }], "1", { now: NOW + 9, used: 0, most: 1e6 });
  await keep(emails[1]!);
  expect(await rows.textSince()).toBeUndefined();
  await keep(emails[2]!);
  expect(await rows.textSince()).toBe(NOW + 2);
  await keep(emails[0]!);
  expect(await rows.textSince()).toBeNull();
});

const SEEDS = Number(process.env.MUU_SEEDS ?? 20);
const FIRST_SEED = Number(process.env.MUU_SEED ?? 0);
const WORDS = ["casa", "casado", "casar", "peña", "Perú", "uno", "dos"];

/** What anybody would say that the answer is, going through all the messages. */
function answer(text: string, emails: ReadonlyMap<string, Email>, texts: ReadonlyMap<string, string>, order: readonly string[], spam: ReadonlySet<string>): readonly string[] {
  const fold = (said: string): string => said.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const parsed = parseSearchQuery(text, new Date(NOW * 1000));
  const isOne = (email: Email): boolean =>
    parsed.groups.filter((group) => !isEmptyGroup(group)).some((group) => {
      const places = Object.keys(email.mailboxIds ?? {});
      if (group.inMailbox === undefined && places.some((id) => id === "spam" || id === "trash")) return false;
      if (group.inMailbox !== undefined && group.inMailbox !== "anywhere" && !places.includes(group.inMailbox)) return false;
      const { $seen = false, $flagged = false, "$label:casa": label = false } = email.keywords ?? {};
      if (group.unread !== undefined && group.unread === $seen) return false;
      if (group.starred !== undefined && group.starred !== $flagged) return false;
      if (group.label !== undefined && !label) return false;
      if (group.hasAttachment !== undefined && group.hasAttachment !== email.hasAttachment) return false;
      if (group.after !== undefined && Date.parse(email.receivedAt ?? "") < Date.parse(group.after)) return false;
      if (group.before !== undefined && Date.parse(email.receivedAt ?? "") >= Date.parse(group.before)) return false;
      if (group.text === "") return true;
      const words = fold(`${email.subject ?? ""} ${email.from?.[0]?.name ?? ""} ${texts.get(email.id) ?? email.preview ?? ""}`).split(" ");
      return !spam.has(email.id) && group.text.split(" ").every((word) => (word.startsWith('"') ? words.includes(fold(word.slice(1, -1))) : words.some((one) => (word.length === 1 ? one === fold(word) : one.startsWith(fold(word))))));
    });
  const newest = new Map<string, string>();
  for (const id of order) {
    const email = emails.get(id);
    if (email !== undefined && isOne(email)) newest.set(email.threadId ?? "", id);
  }
  return order.filter((id) => newest.get(emails.get(id)?.threadId ?? "") === id).reverse();
}

it(`answers what going through every message would, page after page, with what waits on them (${SEEDS} stories)`, async () => {
  let found = 0;
  for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
    const some = randomOf(seed);
    const pick = <T>(list: readonly T[]): T => list[some(list.length)]!;
    const phrase = (): string => Array.from({ length: some(3) }, () => pick(WORDS)).join(" ");
    const before = (await connection.all("SELECT id FROM message")).map(({ id }) => String(id));
    const emails = Array.from({ length: 40 }, (_, n) =>
      mail(`s${seed}m${n}`, -some(30) * 40_000, {
        threadId: `s${seed}t${some(18)}`, subject: phrase(), preview: phrase(), from: [{ name: pick(WORDS), email: "x@y.z" }], hasAttachment: some(3) === 0, mailboxIds: { [pick(["inbox", "inbox", "old", "trash", "spam"])]: true },
        keywords: { ...(some(2) === 0 && { $seen: true }), ...(some(4) === 0 && { $flagged: true }), ...(some(4) === 0 && { "$label:casa": true }) },
      }),
    );
    await rows.write({ emails, gone: before });
    const texts = new Map<string, string>();
    for (const email of emails.filter(({ mailboxIds }) => mailboxIds?.spam !== true && some(2) === 0)) texts.set(email.id, `${phrase()} fin`);
    await rows.contents.keep(emails.filter(({ id }) => texts.has(id)).map((email) => ({ ...email, textBody: [{ partId: "1", type: "text/plain" } as never], bodyValues: { "1": { value: texts.get(email.id) ?? "", isEncodingProblem: false, isTruncated: false } } })), "1", { now: NOW, used: 0, most: 1e7 });
    const order = (await connection.all("SELECT id FROM message ORDER BY pk")).map(({ id }) => String(id));
    const spam = new Set(emails.filter(({ mailboxIds }) => mailboxIds?.spam === true).map(({ id }) => id));
    // What was done here, and the copy does not have.
    const done = new Map(emails.filter(() => some(4) === 0).map((email) => [email.id, { ...email, mailboxIds: { [pick(["inbox", "old", "trash"])]: true }, keywords: { ...(some(2) === 0 && { $seen: true }), ...(some(2) === 0 && { $flagged: true }) } }]));
    const over: Over | undefined = some(3) === 0 ? undefined : { ids: [...done.keys()], paint: (email) => done.get(email.id) ?? email };
    const now = new Map(emails.map((email) => [email.id, over?.paint(email) ?? email]));

    for (let turn = 0; turn < 12; turn += 1) {
      const group = (): string => {
        const parts = [pick([phrase(), `"${pick(WORDS)}"`, pick(WORDS).slice(0, 1 + some(4)), ""]), pick(["", "", "is:unread", "is:read"]), pick(["", "", "is:starred", "-is:starred"]), pick(["", "", "has:attachment", "-has:attachment"]), pick(["", "", "in:old", "in:trash", "in:anywhere"]), pick(["", "", "after:2026/12/20", "before:2026/12/25"])];
        if (parts[0] !== "" && some(3) === 0) parts.push("label:casa");
        return parts.filter((part) => part !== "").join(" ");
      };
      const text = Array.from({ length: some(3) === 0 ? 2 : 1 }, group).join(" OR ");
      const { filter } = planFilter(parseSearchQuery(text, new Date(NOW * 1000)), FOLDERS, { filtersAlone: true });
      if (filter == null) continue;
      const question = questionOf(filter, { hidden: ["trash", "spam"], junk: "spam" });
      const size = 1 + some(9);
      const seen: string[] = [];
      let below: Parameters<MailRows["search"]>[1];
      for (;;) {
        const page = await rows.search(question, below, size, over);
        seen.push(...ids(page.conversations));
        if (!page.more) break;
        // As a list asks: from its last row, or from where the page ended when it shows nothing.
        below = page.next;
      }
      const wanted = answer(text, now, texts, order, spam);
      expect({ seed, text, size, seen }).toEqual({ seed, text, size, seen: wanted });
      found += wanted.length;
    }
  }
  expect(found).toBeGreaterThan(SEEDS * 20);
}, 60_000 + SEEDS * 500);
