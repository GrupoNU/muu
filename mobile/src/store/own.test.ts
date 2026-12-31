import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { openDatabase, type Connection } from "./db";
import { ActionRows, type Action } from "./actions";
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

describe("what was done to the mail", () => {
  const action = (seq: number, more: Partial<Action> = {}): Action => ({
    seq, wish: { kind: "move", ids: ["m1"], from: "f1", to: "f2" }, targets: [{ id: "m1", blob: "b1", second: 7, folders: ["f1"] }],
    folders: { f1: '["inbox"]', f2: '["archive"]' }, signIn: "ana", epoch: "e1", made: 5, undoes: false, asked: undefined, answered: undefined, ...more,
  });

  it("is read as it was written, in order, and a number is never used again", async () => {
    await prepareOwn(connection);
    const rows = new ActionRows(connection);
    expect(await rows.next()).toBe(1);
    await rows.change({ put: [action(2, { asked: 9, epoch: null, undoes: true }), action(1)] });
    await rows.change({ put: [action(1, { answered: 8 })] });
    expect(await rows.all()).toEqual([action(1, { answered: 8 }), action(2, { asked: 9, epoch: null, undoes: true })]);
    await rows.change({ drop: [1, 2] });
    expect([await rows.all(), await rows.next()]).toEqual([[], 3]);
  });

  it("keeps everything that the person did not see yet", async () => {
    await prepareOwn(connection);
    const rows = new ActionRows(connection);
    const untold = (["refused", "folderGone"] as const).map((kind) => ({ kind, undoing: false, messages: 2, at: 5 }));
    await rows.change({ untold });
    expect(await rows.untold()).toEqual(untold);
    await rows.change({ untold: [] });
    expect(await rows.untold()).toEqual([]);
  });

  it("says which rows it cannot read, apart from the others", async () => {
    await prepareOwn(connection);
    const rows = new ActionRows(connection);
    await rows.change({ put: [action(1), action(2)] });
    await connection.batch([["UPDATE action SET change = 'x' WHERE seq = 1"]]);
    expect([await rows.all(), await rows.unreadable()]).toEqual([[action(2)], [1]]);
  });

  it("gets its columns in a file of the version before, with what was being written", async () => {
    // As the first version made it.
    await connection.batch([
      ["CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID"],
      ["CREATE TABLE draft (id TEXT PRIMARY KEY, data TEXT NOT NULL)"],
      ["CREATE TABLE quote (draft TEXT PRIMARY KEY, data TEXT NOT NULL)"],
      ["CREATE TABLE action (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, targets TEXT NOT NULL, change TEXT NOT NULL, made INTEGER NOT NULL, asked INTEGER, undoes INTEGER)"],
      ["CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID"],
      ["INSERT INTO draft (id, data) VALUES ('d1', 'one')"],
      ["PRAGMA user_version = 1"],
    ]);
    // Who writes and who acts ask for it at the same moment.
    await Promise.all([prepareOwn(connection), prepareOwn(connection)]);
    await new ActionRows(connection).change({ put: [action(1)] });
    expect(await new ActionRows(connection).all()).toEqual([action(1)]);
    expect(await new OwnRows(connection).drafts()).toEqual([{ id: "d1", data: "one" }]);
  });
});
