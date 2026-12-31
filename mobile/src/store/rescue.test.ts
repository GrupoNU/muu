import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { ActionRows, type Action } from "./actions";
import { openDatabase, StoreError, type Connection } from "./db";
import { prepareOwn } from "./own";
import { rescueActions, type Damaged } from "./rescue";

/** Two that were damaged and know nothing of each other. The rest is in state/badDays.test.ts, with the keeper. */
const roots: string[] = [];
const connections: Connection[] = [];
afterEach(async () => {
  for (const one of connections.splice(0)) await one.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const own = async (...ids: string[]): Promise<Connection> => {
  const folder = mkdtempSync(join(tmpdir(), "muu-rescue-"));
  roots.push(folder);
  const one = await openDatabase(nodeDriver(), { folder, key: "ab".repeat(32), kind: "own" });
  connections.push(one);
  await prepareOwn(one);
  const put = ids.map((id, n): Action => ({ seq: n + 1, wish: { kind: "keywords", ids: [id], set: { $flagged: true } }, targets: [{ id, blob: id, second: 1, folders: [] }], folders: {}, signIn: "ana", epoch: "e1", made: 1, undoes: false }));
  await new ActionRows(one).change({ put });
  return one;
};
const damaged = (since: number, one: Connection | "broken"): Damaged => ({ name: `d${since}`, since, open: () => Promise.resolve(one) });
const taken = async (...all: Damaged[]): Promise<readonly [readonly string[], readonly string[]]> => {
  const to = await own();
  await rescueActions(to, all, 10, () => Promise.resolve());
  const rows = new ActionRows(to);
  return [(await rows.all()).flatMap(({ targets }) => targets.map(({ id }) => id)), (await rows.untold()).map(({ kind }) => kind)];
};

it("what waited in the older one goes before what waited in the newer one", async () => {
  const [older, newer] = [damaged(1, await own("a", "b", "c")), damaged(2, await own("d"))];
  expect(await taken(newer, older)).toEqual([["a", "b", "c", "d"], []]);
});

it("what is done afterwards has a number over zero, although what was taken has none", async () => {
  const from = await own("a", "b");
  await from.batch([["UPDATE action SET seq = seq - 9"]]);
  const to = await own();
  await rescueActions(to, [damaged(1, from)], 10, () => Promise.resolve());
  expect([(await new ActionRows(to).all()).map(({ seq }) => seq), await new ActionRows(to).next()]).toEqual([[-8, -7], 1]);
});

it("an older one is not done again when the newer one cannot say whether it took it", async () => {
  expect(await taken(damaged(1, await own("a")), damaged(2, "broken"))).toEqual([[], ["unread"]]);
  const newer = await own("b");
  const mute: Connection = { ...newer, all: (sql, params) => (sql.includes("rescued:") ? Promise.reject(new StoreError("damaged")) : newer.all(sql, params)) };
  expect(await taken(damaged(1, await own("a")), damaged(2, mute))).toEqual([["b"], ["unread"]]);
});
