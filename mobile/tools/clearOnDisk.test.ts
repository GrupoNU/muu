/** @jest-environment node */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { clearInGroups, clearOnDisk, control } from "./clearOnDisk";

const STORE = "Library/Application Support/mail/one/a1";
let root: string;

const put = (path: string, bytes: string | Buffer): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), bytes);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "muu-disk-"));
  // What a key makes of a database looks like this.
  for (const name of ["mail.db", "own.db", "own.db-wal"]) put(`${STORE}/${name}`, randomBytes(9000));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("finds nothing in what is encrypted, and sees that it would have", () => {
  expect(control(root)).toEqual([]);
  expect(clearOnDisk(root)).toEqual([]);
  expect(existsSync(join(root, "Library/Application Support/mail/control"))).toBe(false);
});

it("finds a database that was written without its encryption, also when it is empty of words", () => {
  rmSync(join(root, STORE, "own.db"));
  const database = new DatabaseSync(join(root, STORE, "own.db"));
  database.exec("CREATE TABLE t (a TEXT)");
  database.close();
  expect(clearOnDisk(root)).toEqual([`${STORE}/own.db opens without a key`]);
});

it.each([
  ["what was not moved to the database yet", `${STORE}/mail.db-wal`, "utf8"],
  ["the system's cache of the network", "Library/Caches/com.example.muu/Cache.db", "utf8"],
  ["a setting", "Library/Preferences/com.example.muu.plist", "utf16le"],
] as const)("finds a word in %s", (_name, path, how) => {
  put(path, Buffer.concat([randomBytes(5000), Buffer.from("Zanahorias, tomates", how)]));
  expect(clearOnDisk(root)).toEqual([`"Zanahorias" is in clear in ${path}`]);
});

it("does not take for a fault what somebody opened, that is lent in clear", () => {
  put("Library/Caches/mail/s1/x/plano-0.txt", "nobody.7731");
  expect(clearOnDisk(root)).toEqual([]);
});

it("does not say that all is well when there is nothing to look at", () => {
  rmSync(join(root, STORE, "own.db"));
  put(`${STORE}/mail.db`, "");
  expect(clearOnDisk(root)).toEqual(["there is no mail.db to look at", "there is no own.db to look at"]);
});

it("finds what an extension could read of somebody in the folder of a group", () => {
  const groups = `group.com.example.muu.push\t${root}\n`;
  put("push/subscriptions/one", randomBytes(900));
  put("push/settings", '{"removal":"archive"}');
  expect(clearInGroups(groups)).toEqual([]);
  put("push/subscriptions/two", JSON.stringify({ accounts: [{ address: "ana@example.com" }] }));
  expect(clearInGroups(groups)).toEqual(['"example.com" is in clear in push/subscriptions/two']);
  expect(clearInGroups("")).toEqual(["there are no groups to look at"]);
});
