import type { Email, EmailBodyPart, Mailbox } from "@muu/core/mail/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { MOST_BODY, type MailContents } from "./contents";
import { MOST_TEXT } from "./plainText";
import { openDatabase, type Connection } from "./db";
import { MailRows, prepareMail } from "./mail";

let folder: string;
let connection: Connection;
let rows: MailRows;
let contents: MailContents;
const NOW = Date.parse("2026-12-30T12:00:00Z") / 1000;
const DAY = 86_400;
const PLENTY = { now: NOW, used: 0, most: 10_000_000 };

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "muu-contents-"));
  connection = await openDatabase(nodeDriver(), { folder, key: "cd".repeat(32), kind: "mail" });
  await prepareMail(connection);
  rows = new MailRows(connection);
  contents = rows.contents;
  const mailbox = (id: string, role: string | null) => ({ id, name: id, role }) as unknown as Mailbox;
  await rows.setMailboxes([mailbox("inbox", "inbox"), mailbox("spam", "junk"), mailbox("old", null)]);
  await contents.setPolicy("1");
});
afterEach(async () => {
  await connection.close();
  rmSync(folder, { recursive: true, force: true });
});

const at = (second: number): string => new Date(second * 1000).toISOString().replace(".000Z", "Z");
const FILE: EmailBodyPart = { partId: "2", blobId: "p2", size: 9, name: "plan.pdf", type: "application/pdf", charset: null, disposition: "attachment", cid: null, language: null, location: null };
const row = (id: string, change: Partial<Email> = {}): Email => ({
  id, blobId: `b-${id}`, threadId: `t-${id}`, mailboxIds: { inbox: true }, keywords: {}, receivedAt: at(NOW - DAY),
  from: [{ name: null, email: "bea@example.org" }], to: null, subject: "Hola", preview: "", hasAttachment: false, size: 100, ...change,
});
const whole = (email: Email, text = "<p>Hola</p>", change: Partial<Email> = {}): Email => ({
  ...email, htmlBody: [{ ...FILE, partId: "1", blobId: null, type: "text/html" }], bodyValues: { "1": { value: text, isEncodingProblem: false, isTruncated: false } }, attachments: [], ...change,
});
const held = async (...blobs: string[]): Promise<readonly string[]> => [...(await contents.bodies(blobs)).keys()].sort();

it("gives a body back as the server said it, without what a message can change", async () => {
  await rows.write({ emails: [row("m1")] });
  const html = '<p onclick="steal()">Ñandú 🦙</p><script>steal()</script>';
  await contents.keep([whole(row("m1"), html, { attachments: [FILE], headers: [{ name: "X", value: "y" }], "muu:suspicious": true })], "1", PLENTY);
  const body = (await contents.bodies(["b-m1"])).get("b-m1");
  // Nobody cleaned it here. Whoever shows it does.
  expect(body).toMatchObject({ bodyValues: { "1": { value: html } }, attachments: [FILE], headers: [{ name: "X", value: "y" }], "muu:suspicious": true });
  for (const name of ["id", "blobId", "threadId", "mailboxIds", "keywords", "receivedAt"]) expect(body).not.toHaveProperty(name);
});

it("tells a message without files from one that nobody said whether it has any", async () => {
  await rows.write({ emails: [row("m1"), row("m2")] });
  const { attachments: _unsaid, ...silent } = whole(row("m2"));
  await contents.keep([whole(row("m1")), silent], "1", PLENTY);
  const bodies = await contents.bodies(["b-m1", "b-m2"]);
  expect([bodies.get("b-m1")?.attachments, bodies.has("b-m2"), bodies.get("b-m2")?.attachments]).toEqual([[], true, undefined]);
  expect(await contents.attachments(["b-m1", "b-m2"])).toEqual(new Map());
});

it("never gives what came under another policy of the server, and does not take it", async () => {
  await rows.write({ emails: [row("m1"), row("m2")] });
  await contents.keep([whole(row("m1"))], "1", PLENTY);
  await contents.setPolicy("2");
  expect(await held("b-m1")).toEqual([]);
  expect(await contents.attachments(["b-m1"])).toEqual(new Map());
  // An answer that was on its way when the policy changed.
  await contents.keep([whole(row("m2"))], "1", PLENTY);
  expect(await held("b-m2")).toEqual([]);
  expect(await contents.stale(0, 9)).toEqual(["b-m1"]);
  expect((await contents.missing(0, new Set(), 9)).map(({ id }) => id).sort()).toEqual(["m1", "m2"]);
  await contents.keep([whole(row("m1"))], "2", PLENTY);
  expect(await held("b-m1")).toEqual(["b-m1"]);
  // And it does not come back with the policy it had.
  await contents.setPolicy("1");
  expect(await held("b-m1")).toEqual([]);
});

it("gives the words of what can be shown, and of nothing else", async () => {
  await rows.write({ emails: [row("m1"), row("m2"), row("m3")] });
  await contents.keep([whole(row("m1"), "", { textBody: [{ ...FILE, partId: "1", type: "text/html" }] }), whole(row("m2"), "<p>uno</p>", { textBody: [{ ...FILE, partId: "1", type: "text/html" }] })], "1", PLENTY);
  expect(await contents.texts(["m1", "m2", "m3"])).toEqual(new Map([["m2", "uno"]]));
  await contents.setPolicy("2");
  expect(await contents.texts(["m2"])).toEqual(new Map());
  await contents.setPolicy("1");
  await rows.write({ light: [{ ...row("m2"), mailboxIds: { spam: true } }] });
  expect(await contents.texts(["m2"])).toEqual(new Map());
});

it("keeps nothing of Spam, nor of a message that is not here", async () => {
  await rows.write({ emails: [row("m1", { mailboxIds: { spam: true } }), row("m2"), row("m3")] });
  await contents.keep([whole(row("m1")), whole(row("m2")), whole(row("m3")), whole(row("m9"))], "1", PLENTY);
  expect(await held("b-m1", "b-m2", "b-m3", "b-m9")).toEqual(["b-m2", "b-m3"]);
  expect((await contents.missing(0, new Set(), 9)).map(({ id }) => id)).toEqual([]);
  // One goes to Spam and the other leaves. They are not given from that moment, although they are still there.
  await rows.write({ emails: [row("m2", { mailboxIds: { spam: true } })], gone: ["m3"] });
  expect(await held("b-m2", "b-m3")).toEqual([]);
  expect([...(await contents.stale(0, 9))].sort()).toEqual(["b-m2", "b-m3"]);
  // Another message has the same bytes, and is not Spam.
  await rows.write({ emails: [row("m4", { blobId: "b-m2" })] });
  expect(await contents.stale(0, 9)).toEqual(["b-m3"]);
  await contents.drop(["b-m3"]);
  expect(await held("b-m2", "b-m3")).toEqual(["b-m2"]);
});

it("says which ones are missing, the newest first, and not the ones it was told to pass", async () => {
  await rows.write({ emails: [1, 2, 3, 4].map((n) => row(`m${n}`, { receivedAt: at(NOW - n * DAY) })) });
  await contents.keep([whole(row("m2"))], "1", PLENTY);
  expect(await contents.missing(NOW - 3 * DAY, new Set(["b-m1"]), 9)).toEqual([{ id: "m3", blob: "b-m3", second: NOW - 3 * DAY, size: 100 }]);
});

it("lets go of the least wanted when there is no room: what was opened counts from that day", async () => {
  const text = "x".repeat(1_000);
  const emails = [1, 2, 3, 4].map((n) => row(`m${n}`, { receivedAt: at(NOW - n * DAY) }));
  await rows.write({ emails });
  await contents.keep(emails.map((email) => whole(email, text)), "1", PLENTY);
  const { size, least } = await contents.room();
  expect(size).toBeGreaterThan(4_000);
  expect(least).toBe(NOW - 4 * DAY);
  await contents.opened(["b-m4"], NOW);
  await contents.keep([whole(emails[0]!, text)], "1", { ...PLENTY, most: Math.ceil((size * 3) / 4) });
  expect(await held("b-m1", "b-m2", "b-m3", "b-m4")).toEqual(["b-m1", "b-m2", "b-m4"]);
  // And after a time, whatever the room.
  expect(await contents.stale(NOW - 1.5 * DAY, 9)).toEqual(["b-m2"]);
});

it("a date that is still to come does not keep anything for ever", async () => {
  const email = row("m1", { receivedAt: "2099-01-01T00:00:00Z" });
  await rows.write({ emails: [email] });
  await contents.keep([whole(email)], "1", PLENTY);
  expect(await contents.stale(NOW + 1, 9)).toEqual(["b-m1"]);
});

it("remembers that one is too large, and does not ask for it again and again", async () => {
  await rows.write({ emails: [row("m1")] });
  await contents.keep([whole(row("m1"), "x".repeat(MOST_BODY), { attachments: [FILE] })], "1", PLENTY);
  expect(await held("b-m1")).toEqual([]);
  expect(await contents.missing(0, new Set(), 9)).toEqual([]);
  expect((await contents.room()).size).toBeLessThan(2.5 * MOST_TEXT + 1_000);
});

it("counts what the index grows with a text, and not only the text", async () => {
  const emails = Array.from({ length: 200 }, (_, n) => row(`m${n}`));
  await rows.write({ emails });
  const index = async (): Promise<number> => Number((await connection.all("SELECT sum(length(block)) AS n FROM words_data"))[0]?.n);
  const rest = async (): Promise<number> => Number((await connection.all("SELECT sum(length(CAST(data AS BLOB)) + length(CAST(files AS BLOB)) + length(CAST(text AS BLOB))) AS n FROM body"))[0]?.n);
  const before = await index();
  // Words as people write them: a few many times, and many once.
  const texts = emails.map((email, n) => whole(email, `<p>${Array.from({ length: 600 }, (_, k) => `palabra${Math.floor(((n * 600 + k) * 7_919) % (k % 3 === 0 ? 90_001 : 211))}`).join(" ")}</p>`));
  for (let n = 0; n < 200; n += 10) await contents.keep(texts.slice(n, n + 10), "1", PLENTY);
  const grown = (await index()) - before;
  const counted = (await contents.room()).size - (await rest());
  expect(grown).toBeGreaterThan(100_000);
  expect(counted).toBeGreaterThanOrEqual(grown);
});

it("a body that does not parse is not here, and holds up none of the others", async () => {
  await rows.write({ emails: [row("m1"), row("m2")] });
  await contents.keep([whole(row("m1")), whole(row("m2"))], "1", PLENTY);
  await connection.all("UPDATE body SET data = '{' WHERE blob = 'b-m1'");
  expect(await held("b-m1", "b-m2")).toEqual(["b-m2"]);
});

it("a list from the phone names the file of an unread message, as the server's does", async () => {
  const emails = [row("m1", { hasAttachment: true }), row("m2", { hasAttachment: true, keywords: { $seen: true } }), row("m3", { hasAttachment: true })];
  await rows.write({ emails });
  await contents.keep([whole(emails[0]!, "", { attachments: [FILE] }), whole(emails[1]!, "", { attachments: [FILE] })], "1", PLENTY);
  expect([...(await contents.attachments(["b-m1", "b-m2"])).keys()].sort()).toEqual(["b-m1", "b-m2"]);
  await rows.write({ emails: [{ ...emails[1]!, mailboxIds: { spam: true } }] });
  expect([...(await contents.attachments(["b-m1", "b-m2"])).keys()]).toEqual(["b-m1"]);
  await rows.write({ emails: [emails[1]!] });
  const page = await rows.page({ kind: "folder", mailboxId: "inbox" }, undefined, 9);
  const named = Object.fromEntries(page.map(({ latest, messages }) => [latest.id, [latest.attachments?.[0]?.name, messages[0]?.attachments?.[0]?.name]]));
  expect(named).toEqual({ m1: ["plan.pdf", "plan.pdf"], m2: [undefined, undefined], m3: [undefined, undefined] });
});

it("files: the least used leave, and those whose message is not here", async () => {
  await rows.write({ emails: [row("m1"), row("m2"), row("m3", { mailboxIds: { spam: true } })] });
  const file = (n: number, owner: string) => ({ blob: `p${n}`, owner, name: `f${n}`, size: 100 });
  expect(await contents.addFile(file(1, "b-m1"), NOW)).toBe(true);
  expect(await contents.addFile(file(2, "b-m1"), NOW + 1)).toBe(true);
  expect(await contents.addFile(file(3, "b-m2"), NOW + 2)).toBe(true);
  expect(await contents.addFile(file(4, "b-m3"), NOW)).toBe(false);
  expect(await contents.addFile(file(5, "b-m9"), NOW)).toBe(false);
  await contents.openedFile("p1", NOW + 3);
  expect([...(await contents.tidyFiles(200))].sort()).toEqual(["f1", "f3"]);
  await rows.write({ gone: ["m1"] });
  expect(await contents.file("p1")).toBeUndefined();
  expect([...(await contents.tidyFiles(200))]).toEqual(["f3"]);
  await contents.dropFile("f3");
  expect(await contents.file("p3")).toBeUndefined();
});
