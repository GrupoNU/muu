import type { Email } from "@muu/core/mail/types";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { DiskSealed } from "../test/sealed";
import { openDatabase, type Connection } from "./db";
import { BLOCK, KeptFiles, MOST_FILES } from "./files";
import { MailRows, prepareMail } from "./mail";

const NOW = Date.parse("2026-12-30T12:00:00Z");
let root: string;
let folder: string;
let connection: Connection;
let rows: MailRows;
let sealed: DiskSealed;
let kept: KeptFiles;
let count: number;
let now: number;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "muu-files-"));
  folder = join(root, "a1");
  mkdirSync(folder);
  connection = await openDatabase(nodeDriver(), { folder, key: "cd".repeat(32), kind: "mail" });
  await prepareMail(connection);
  rows = new MailRows(connection);
  const email = { id: "m1", blobId: "b1", mailboxIds: { inbox: true }, keywords: {}, receivedAt: "2026-12-29T12:00:00Z" } as Email;
  await rows.write({ emails: [email, { ...email, id: "m2", blobId: "b2" }] });
  sealed = new DiskSealed();
  count = 0;
  now = NOW;
  kept = withKey("11".repeat(32));
});
afterEach(async () => {
  await connection.close();
  rmSync(root, { recursive: true, force: true });
});

const withKey = (files: string): KeptFiles =>
  new KeptFiles({ sealed, open: () => Promise.resolve({ rows, account: { folder, files } }), random: () => `f${(count += 1)}`, now: () => now });
const names = (): string[] => (existsSync(join(folder, "files")) ? readdirSync(join(folder, "files")).sort() : []);
const LETTER = "Dear Luis, the plan is this one. ";
const bytesOf = (size: number): Uint8Array => new TextEncoder().encode(LETTER.repeat(Math.ceil(size / LETTER.length))).slice(0, size);

async function keep(blob: string, bytes: Uint8Array, { owner = "b1", pieces = 7_000, size = bytes.length } = {}): Promise<void> {
  const keeping = await kept.keep(blob, owner, size);
  for (let at = 0; at < bytes.length; at += pieces) await keeping?.add(bytes.slice(at, at + pieces));
  await keeping?.end();
}
async function read(blob: string, from = kept): Promise<Uint8Array | undefined> {
  const chunks = await from.read(blob);
  if (chunks === undefined) return undefined;
  const all: Uint8Array[] = [];
  for await (const chunk of chunks) all.push(chunk);
  return new Uint8Array(Buffer.concat(all));
}

it.each([0, 1, BLOCK - 1, BLOCK, BLOCK + 1, 3 * BLOCK])("a file of %d bytes comes back whole, and is not in clear", async (size) => {
  const bytes = bytesOf(size);
  await keep("p1", bytes, { pieces: 50_000 });
  expect(await read("p1")).toEqual(bytes);
  const [name = ""] = names();
  expect(names()).toHaveLength(1);
  expect(readFileSync(join(folder, "files", name)).includes("Dear Luis")).toBe(false);
});

it("pieces larger than a block, and of any size, are the same file", async () => {
  const bytes = bytesOf(5 * BLOCK + 12);
  await keep("p1", bytes, { pieces: 2 * BLOCK + 1 });
  expect(await read("p1")).toEqual(bytes);
});

it("one that is damaged, or of another key, is said not to be here, and goes", async () => {
  await keep("p1", bytesOf(2 * BLOCK));
  await expect(read("p1", withKey("22".repeat(32)))).rejects.toThrow();
  expect(names()).toEqual([]);
  expect(await read("p1")).toBeUndefined();
  await keep("p1", bytesOf(10));
  const [name = ""] = names();
  writeFileSync(join(folder, "files", name), "");
  expect(await read("p1")).toBeUndefined();
  expect(await rows.contents.file("p1")).toBeUndefined();
});

it("two files whose names were changed for each other do not open", async () => {
  await keep("p1", bytesOf(10));
  await keep("p2", bytesOf(20));
  await connection.batch([["UPDATE file SET name = 'x' WHERE blob = 'p1'"], ["UPDATE file SET name = 'f1' WHERE blob = 'p2'"]]);
  await expect(read("p2")).rejects.toThrow();
});

it("gives nothing once its session ended, and does not lose it", async () => {
  await keep("p1", bytesOf(10));
  let isShut = true;
  const gated = new KeptFiles({ sealed, open: () => Promise.resolve({ rows, account: { folder, files: "11".repeat(32) } }), random: () => "x", now: () => now, isShut: () => isShut });
  expect(await read("p1", gated)).toBeUndefined();
  isShut = false;
  expect(await read("p1", gated)).toEqual(bytesOf(10));
});

it("a download that is cut leaves nothing", async () => {
  const keeping = await kept.keep("p1", "b1", 3 * BLOCK);
  await keeping?.add(bytesOf(2 * BLOCK));
  expect(names()).toHaveLength(1);
  await keeping?.cancel();
  expect(names()).toEqual([]);
  // The app closed in the middle: nobody canceled.
  await (await kept.keep("p1", "b1", 3 * BLOCK))?.add(bytesOf(2 * BLOCK));
  await withKey("11".repeat(32)).tidy();
  expect(names()).toEqual([]);
});

it("putting things in order does not touch what is arriving", async () => {
  const keeping = await kept.keep("p1", "b1", 2 * BLOCK);
  await keeping?.add(bytesOf(BLOCK + 1));
  await kept.tidy();
  await keeping?.add(bytesOf(BLOCK - 1));
  await keeping?.end();
  expect((await read("p1"))?.length).toBe(2 * BLOCK);
});

it("a disk that fills is not a failure of who downloads, and leaves nothing", async () => {
  sealed.most = 1;
  await keep("p1", bytesOf(3 * BLOCK));
  expect(names()).toEqual([]);
  expect(await read("p1")).toBeUndefined();
});

it("is not kept without room, nor when it is too large, also if it did not say so", async () => {
  sealed.phone = { free: 500 * 1024 * 1024, saving: false };
  await keep("p1", bytesOf(10));
  sealed.phone = { free: 10 * MOST_FILES, saving: false };
  expect(await kept.keep("p1", "b1", MOST_FILES / 4 + 1)).toBeUndefined();
  expect(names()).toEqual([]);
});

it("nothing is kept of a message that is not here", async () => {
  await keep("p1", bytesOf(10), { owner: "b9" });
  expect(names()).toEqual([]);
});

it("goes with its message", async () => {
  await keep("p1", bytesOf(10));
  await keep("p2", bytesOf(10), { owner: "b2" });
  await rows.write({ gone: ["m1"] });
  await kept.tidy();
  expect(names()).toEqual(["f2"]);
  expect(await read("p1")).toBeUndefined();
});

it("what arrives after an order erased the account brings nothing back", async () => {
  const keeping = await kept.keep("p1", "b1", 3 * BLOCK);
  await keeping?.add(bytesOf(2 * BLOCK));
  rmSync(folder, { recursive: true, force: true });
  await keeping?.add(bytesOf(BLOCK));
  await keeping?.end();
  await (await kept.keep("p2", "b1", 10))?.end();
  expect(existsSync(folder)).toBe(false);
});
