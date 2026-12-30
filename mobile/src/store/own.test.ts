import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { openDatabase, type Connection } from "./db";
import { OwnRows, prepareOwn } from "./own";

const KEY = "ab".repeat(32);
let folder: string;
let connection: Connection;

const open = async (): Promise<Connection> => openDatabase(nodeDriver(), { folder, key: KEY, kind: "own" });

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "muu-rows-"));
  connection = await open();
});
afterEach(async () => {
  await connection.close();
  rmSync(folder, { recursive: true, force: true });
});

it("is made once, and is as it was on every other start", async () => {
  await prepareOwn(connection);
  await new OwnRows(connection).put("d1", "one");
  await connection.close();
  connection = await open();
  await prepareOwn(connection);
  expect(await new OwnRows(connection).drafts()).toEqual([{ id: "d1", data: "one" }]);
});

it("leaves alone what a newer app wrote", async () => {
  await prepareOwn(connection);
  await new OwnRows(connection).put("d1", "one");
  await connection.all("PRAGMA user_version = 99");
  await expect(prepareOwn(connection)).rejects.toMatchObject({ trouble: "newer" });
  expect(await connection.all("SELECT data FROM draft")).toHaveLength(1);
});

it("is made whole or not at all", async () => {
  const broken: Connection = { ...connection, batch: (commands) => connection.batch([...commands, ["INSERT INTO nowhere VALUES (1)"]]) };
  await expect(prepareOwn(broken)).rejects.toThrow();
  expect(await connection.all("SELECT name FROM sqlite_schema")).toEqual([]);
  await prepareOwn(connection);
});

describe("taking in what was somewhere else", () => {
  it("does it once: the one here counts, also after it is gone", async () => {
    await prepareOwn(connection);
    const rows = new OwnRows(connection);
    expect(await rows.takeIn({ id: "d1", state: "1", data: "old", quote: "said" })).toBe(true);
    await rows.put("d1", "new");
    expect(await rows.takeIn({ id: "d1", state: "1", data: "old", quote: "said" })).toBe(true);
    expect(await rows.drafts()).toEqual([{ id: "d1", data: "new" }]);
    expect(await rows.quote("d1")).toBe("said");
    await rows.remove("d1");
    expect(await rows.quote("d1")).toBeUndefined();
    expect(await rows.takeIn({ id: "d1", state: "1", data: "old" })).toBe(false);
    expect(await rows.drafts()).toEqual([]);
  });

  it("never replaces one that is being written", async () => {
    await prepareOwn(connection);
    const rows = new OwnRows(connection);
    await rows.put("d1", "being written");
    await rows.takeIn({ id: "d1", state: "1", data: "old" });
    expect(await rows.drafts()).toEqual([{ id: "d1", data: "being written" }]);
    await rows.setSetting("signature", "mine");
    await rows.takeInSetting("signature", "old");
    expect(await rows.setting("signature")).toBe("mine");
  });
});
