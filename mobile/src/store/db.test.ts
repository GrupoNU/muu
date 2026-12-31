/** @jest-environment node */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { openDatabase, StoreError, storeError, type Driver } from "./db";

const KEY = "0123456789abcdef".repeat(4);
let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "muu-db-"));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const troubleOf = (work: Promise<unknown>): Promise<unknown> => work.then(() => "none", (error: unknown) => (error instanceof StoreError ? error.trouble : error));

it("writes what is the person's to the disk before saying so, and is in less of a hurry with the copy", async () => {
  const own = await openDatabase(nodeDriver(), { folder, key: KEY, kind: "own" });
  expect(await own.all("PRAGMA synchronous")).toEqual([{ synchronous: 2 }]);
  expect(await own.all("PRAGMA fullfsync")).toEqual([{ fullfsync: 1 }]);
  const mail = await openDatabase(nodeDriver(), { folder, key: KEY, kind: "mail" });
  expect(await mail.all("PRAGMA synchronous")).toEqual([{ synchronous: 1 }]);
  await own.close();
  await mail.close();
});

it.each(["synchronous", "journal_mode", "temp_store", "auto_vacuum"])("does not go on when %s was not taken", async (ignore) => {
  expect(await troubleOf(openDatabase(nodeDriver({ ignore }), { folder, key: KEY, kind: "own" }))).toBe("unsafe");
});

it("does not go on with a library that lets two threads into one connection", async () => {
  const driver: Driver = async (...where) => {
    const connection = await nodeDriver()(...where);
    return {
      ...connection,
      all: (sql, params) => (sql === "PRAGMA compile_options" ? Promise.resolve([{ compile_options: "ENABLE_FTS5" }, { compile_options: "THREADSAFE=2" }]) : connection.all(sql, params)),
    };
  };
  expect(await troubleOf(openDatabase(driver, { folder, key: KEY, kind: "own" }))).toBe("unsafe");
});

it.each([
  ["looks for the file", () => Promise.reject(new Error("dlopen failed: library not found"))],
  ["loads it", () => Promise.resolve([])],
])("does not go on with a library where SQL loads code, when it %s", async (_name, answer) => {
  const driver: Driver = async (...where) => {
    const connection = await nodeDriver()(...where);
    return { ...connection, all: (sql, params) => (sql.includes("load_extension") ? answer() : connection.all(sql, params)) };
  };
  expect(await troubleOf(openDatabase(driver, { folder, key: KEY, kind: "own" }))).toBe("unsafe");
});

it("does not take a damaged file, or another key, for a library where SQL loads code", async () => {
  // SQLCipher reads the first page for whatever is asked, that included.
  const driver: Driver = async (...where) => {
    const connection = await nodeDriver()(...where);
    return { ...connection, all: (sql, params) => (sql.startsWith("SELECT") ? Promise.reject(Object.assign(new Error("file is not a database"), { code: 26 })) : connection.all(sql, params)) };
  };
  expect(await troubleOf(openDatabase(driver, { folder, key: KEY, kind: "own" }))).toBe("damaged");
});

it("writes nothing with a library that has no encryption", async () => {
  expect(await troubleOf(openDatabase(nodeDriver({ cipher: false }), { folder, key: KEY, kind: "own" }))).toBe("unsafe");
  expect(existsSync(join(folder, "own.db")) ? statSync(join(folder, "own.db")).size : 0).toBe(0);
  expect(existsSync(join(folder, "own.db-wal"))).toBe(false);
});

it.each([[[]], [[{ cipher_provider: "openssl" }]]])("does not go on when the encryption is not the one it has to be: %j", async (said) => {
  const close = jest.fn(() => Promise.resolve());
  const asked: string[] = [];
  const driver: Driver = Object.assign(
    () =>
      Promise.resolve({
        all: (sql: string) => {
          asked.push(sql);
          return Promise.resolve(sql === "PRAGMA cipher_version" ? [{ cipher_version: "test" }] : sql === "PRAGMA cipher_provider" ? said : []);
        },
        batch: () => Promise.resolve(),
        interrupt: () => undefined,
        close,
      }),
    { provider: "commoncrypto" },
  );
  expect(await troubleOf(openDatabase(driver, { folder, key: KEY, kind: "own" }))).toBe("unsafe");
  // Nothing was written before it was known.
  expect(asked).toEqual(["PRAGMA cipher_version", "PRAGMA cipher_provider"]);
  expect(close).toHaveBeenCalledTimes(1);
});

it.each(["", "00", KEY.toUpperCase(), `${KEY}'; ATTACH 'x' AS y; --`])("takes no key but a raw one: %p", async (key) => {
  const driver: Driver = jest.fn();
  expect(await troubleOf(openDatabase(driver, { folder, key, kind: "own" }))).toBe("unsafe");
  expect(driver).not.toHaveBeenCalled();
});

it("does all of a batch or nothing", async () => {
  const own = await openDatabase(nodeDriver(), { folder, key: KEY, kind: "own" });
  await own.batch([["CREATE TABLE t (a INTEGER PRIMARY KEY)"], ["INSERT INTO t VALUES (?)", [1]]]);
  await expect(own.batch([["INSERT INTO t VALUES (?)", [2]], ["INSERT INTO t VALUES (?)", [1]]])).rejects.toBeInstanceOf(StoreError);
  expect(await own.all("SELECT a FROM t")).toEqual([{ a: 1 }]);
  await own.close();
});

describe("damage", () => {
  async function damaged(): Promise<void> {
    writeFileSync(join(folder, "own.db"), Buffer.alloc(8192, 7));
    await Promise.resolve();
  }

  it("is said after finding it twice, and the file is as it was", async () => {
    await damaged();
    const driver = jest.fn(nodeDriver());
    expect(await troubleOf(openDatabase(driver, { folder, key: KEY, kind: "own" }))).toBe("damaged");
    expect(driver).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(folder, "own.db"))).toEqual(Buffer.alloc(8192, 7));
  });

  it("that is not there the second time was not damage", async () => {
    let times = 0;
    const real = nodeDriver();
    const driver: Driver = (...where) => {
      times += 1;
      return times === 1 ? Promise.reject(Object.assign(new Error("x"), { code: 26 })) : real(...where);
    };
    await (await openDatabase(driver, { folder, key: KEY, kind: "own" })).close();
    expect(times).toBe(2);
  });

  it("is not what any other error is taken for, nor is it tried twice", async () => {
    for (const code of [undefined, 1, 7, 8, 10, 14, 15, 21, 99]) {
      const driver = jest.fn(() => Promise.reject(Object.assign(new Error("x"), code === undefined ? {} : { code })));
      expect(await troubleOf(openDatabase(driver, { folder, key: KEY, kind: "own" }))).toBe("unknown");
      expect(driver).toHaveBeenCalledTimes(1);
    }
  });
});

it("reads the primary code out of the extended one, and repeats no words of the library", () => {
  const error = storeError(Object.assign(new Error(`fts5: syntax error near "my secret"`), { code: 11, extendedCode: 267 }));
  expect(error).toMatchObject({ trouble: "damaged", code: 267 });
  expect(`${error.message}${error.stack ?? ""}${JSON.stringify(error)}`).not.toContain("secret");
  expect(storeError({ code: 13 }).trouble).toBe("full");
  expect(storeError({ code: 5 }).trouble).toBe("busy");
  expect(storeError("nothing we know").trouble).toBe("unknown");
});

it("closes what it opened when it does not go on", async () => {
  const close = jest.fn(() => Promise.resolve());
  const driver: Driver = () => Promise.resolve({ all: () => Promise.resolve([]), batch: () => Promise.resolve(), interrupt: () => undefined, close });
  expect(await troubleOf(openDatabase(driver, { folder, key: KEY, kind: "mail" }))).toBe("unsafe");
  expect(close).toHaveBeenCalledTimes(1);
});
