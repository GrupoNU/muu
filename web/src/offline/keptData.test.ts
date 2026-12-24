import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeIndexedDB, installKeyRange } from "../test/fakeIndexedDB";
import {
  countRows,
  eraseRows,
  openDatabase,
  request,
  STORE_ADDRESSES,
  STORE_BODIES,
  STORE_HEADERS,
  STORE_MAILBOXES,
  STORE_OUTBOX,
  withTransaction,
  type IdbFactory,
} from "./idb";
import {
  eraseKeptData,
  expireKeptData,
  hasKeptData,
  keepDataFor,
  KEPT_CACHE_TTL_MS,
  KEPT_OUTBOX_TTL_MS,
  keptUnsentCount,
  settleKeptData,
} from "./keptData";

/**
 * Data kept after a refused app password: whose it is, for how long, and that
 * the marker never claims an erasure the browser did not confirm.
 */

const STORES = [STORE_MAILBOXES, STORE_HEADERS, STORE_BODIES, STORE_ADDRESSES, STORE_OUTBOX];
const CACHE = STORES.filter((s) => s !== STORE_OUTBOX);
const ANA = "acc-ana";
const LUIS = "acc-luis";

let restoreKeyRange: () => void;
beforeEach(() => {
  restoreKeyRange = installKeyRange();
  localStorage.clear();
});
afterEach(() => {
  restoreKeyRange();
});

/** A browser: storage, database and a clock the test moves. */
function browser(): {
  fake: FakeIndexedDB;
  targets: { storage: Storage; indexedDB: IDBFactory; now: () => number };
  clock: { at: number };
} {
  const fake = new FakeIndexedDB();
  const clock = { at: 1_800_000_000_000 };
  return {
    fake,
    clock,
    targets: { storage: localStorage, indexedDB: fake as unknown as IDBFactory, now: () => clock.at },
  };
}

/** One row per store for an account. */
async function fill(factory: IdbFactory, accountId: string): Promise<void> {
  const db = await openDatabase(factory);
  if (db === undefined) throw new Error("open failed");
  await withTransaction(db, STORES, "readwrite", async (tx) => {
    for (const name of STORES) {
      const id = `${accountId}-1`;
      await request(tx.objectStore(name).put({ id, key: id, accountId, lastReadAt: 1 }));
    }
  });
  db.close();
}

/** Rows per store, in the order of STORES. */
async function counts(factory: IdbFactory): Promise<(number | undefined)[]> {
  const out: (number | undefined)[] = [];
  for (const name of STORES) out.push(await countRows(factory, name));
  return out;
}

describe("who gets the kept data", () => {
  it("is the same mailbox, however the address is typed", async () => {
    const { targets } = browser();
    await fill(targets.indexedDB, ANA);
    expect(keepDataFor("ana@example.test", targets)).toBe(true);
    await settleKeptData(" Ana@Example.test", ANA, targets);
    expect(await counts(targets.indexedDB)).toEqual([1, 1, 1, 1, 1]);
    expect(hasKeptData(targets)).toBe(false);
  });

  it("is nobody else: their rows go, the new account's own stay", async () => {
    const { targets } = browser();
    await fill(targets.indexedDB, ANA);
    await fill(targets.indexedDB, LUIS);
    localStorage.setItem("muu.search.recent", '["from:boss"]');
    keepDataFor("ana@example.test", targets);
    await settleKeptData("luis@example.test", LUIS, targets);
    expect(await counts(targets.indexedDB)).toEqual([1, 1, 1, 1, 1]);
    // What is left is Luis's: erasing everyone but him changes nothing.
    await eraseRows(targets.indexedDB, STORES, LUIS);
    expect(await counts(targets.indexedDB)).toEqual([1, 1, 1, 1, 1]);
    expect(localStorage.getItem("muu.search.recent")).toBeNull();
    expect(hasKeptData(targets)).toBe(false);
  });

  it("is still marked when the browser refuses the erasure, and is erased the next time", async () => {
    const { fake, targets } = browser();
    await fill(targets.indexedDB, ANA);
    keepDataFor("ana@example.test", targets);
    fake.failNextTransaction = true;
    await settleKeptData("luis@example.test", LUIS, targets);
    expect(hasKeptData(targets)).toBe(true);
    expect(await countRows(targets.indexedDB, STORE_OUTBOX)).toBe(1);

    // Luis has worked meanwhile; the retry must not cost him his Outbox.
    await fill(targets.indexedDB, LUIS);
    await settleKeptData("luis@example.test", LUIS, targets);
    expect(hasKeptData(targets)).toBe(false);
    expect(await counts(targets.indexedDB)).toEqual([1, 1, 1, 1, 1]);
  });

  it("is nobody when the marker cannot be read", async () => {
    const { targets } = browser();
    await fill(targets.indexedDB, ANA);
    localStorage.setItem("muu.offline.keptFor", "{broken");
    await settleKeptData("ana@example.test", "another", targets);
    expect(await counts(targets.indexedDB)).toEqual([0, 0, 0, 0, 0]);
  });

  it("does not touch a browser where nothing is kept", async () => {
    const { targets } = browser();
    await fill(targets.indexedDB, ANA);
    await settleKeptData("luis@example.test", LUIS, targets);
    await expireKeptData(targets);
    expect(await eraseKeptData(targets)).toBe(true);
    expect(await counts(targets.indexedDB)).toEqual([1, 1, 1, 1, 1]);
  });
});

describe("how long it is kept", () => {
  it("is a day for the cache and a week for the Outbox", async () => {
    // Pinned: the numbers are a promise to the person whose mail it is.
    expect(KEPT_CACHE_TTL_MS).toBe(24 * 3_600_000);
    expect(KEPT_OUTBOX_TTL_MS).toBe(7 * 24 * 3_600_000);

    const { targets, clock } = browser();
    await fill(targets.indexedDB, ANA);
    localStorage.setItem("muu.search.recent", '["from:boss"]');
    keepDataFor("ana@example.test", targets);

    clock.at += KEPT_CACHE_TTL_MS - 1;
    await expireKeptData(targets);
    expect(await counts(targets.indexedDB)).toEqual([1, 1, 1, 1, 1]);

    clock.at += 1;
    await expireKeptData(targets);
    expect(await counts(targets.indexedDB)).toEqual([0, 0, 0, 0, 1]);
    expect(localStorage.getItem("muu.search.recent")).toBeNull();
    expect(hasKeptData(targets)).toBe(true);

    clock.at += KEPT_OUTBOX_TTL_MS - KEPT_CACHE_TTL_MS - 1;
    await expireKeptData(targets);
    expect(await countRows(targets.indexedDB, STORE_OUTBOX)).toBe(1);

    clock.at += 1;
    await expireKeptData(targets);
    expect(await counts(targets.indexedDB)).toEqual([0, 0, 0, 0, 0]);
    expect(hasKeptData(targets)).toBe(false);
  });

  it("ends with the cache when no message is waiting", async () => {
    const { targets, clock } = browser();
    await fill(targets.indexedDB, ANA);
    await eraseRows(targets.indexedDB, [STORE_OUTBOX]);
    keepDataFor("ana@example.test", targets);
    clock.at += KEPT_CACHE_TTL_MS;
    await expireKeptData(targets);
    expect(hasKeptData(targets)).toBe(false);
  });

  it("stays marked until the browser confirms", async () => {
    const { fake, targets, clock } = browser();
    await fill(targets.indexedDB, ANA);
    keepDataFor("ana@example.test", targets);
    clock.at += KEPT_OUTBOX_TTL_MS;
    fake.failNextTransaction = true;
    await expireKeptData(targets);
    expect(hasKeptData(targets)).toBe(true);
    await expireKeptData(targets);
    expect(hasKeptData(targets)).toBe(false);
    expect(await counts(targets.indexedDB)).toEqual([0, 0, 0, 0, 0]);
  });

  it("starts again, once, when the clock is set back", async () => {
    const { targets, clock } = browser();
    await fill(targets.indexedDB, ANA);
    keepDataFor("ana@example.test", targets);
    clock.at -= 365 * 24 * 3_600_000;
    await expireKeptData(targets);
    expect(await counts(targets.indexedDB)).toEqual([1, 1, 1, 1, 1]);
    clock.at += KEPT_OUTBOX_TTL_MS;
    await expireKeptData(targets);
    expect(await counts(targets.indexedDB)).toEqual([0, 0, 0, 0, 0]);
  });

  it("finishes before a session that starts at the same moment", async () => {
    const { targets, clock } = browser();
    await fill(targets.indexedDB, ANA);
    keepDataFor("ana@example.test", targets);
    clock.at += KEPT_CACHE_TTL_MS;
    const order: string[] = [];
    await Promise.all([
      expireKeptData(targets).then(() => order.push("expired")),
      settleKeptData("ana@example.test", ANA, targets).then(() => order.push("settled")),
    ]);
    expect(order).toEqual(["expired", "settled"]);
    // Her unsent message is there for her.
    expect(await counts(targets.indexedDB)).toEqual(CACHE.map(() => 0).concat(1));
    expect(hasKeptData(targets)).toBe(false);
  });
});

describe("not me", () => {
  it("counts what would be lost and erases everything", async () => {
    const { targets } = browser();
    await fill(targets.indexedDB, ANA);
    keepDataFor("ana@example.test", targets);
    expect(await keptUnsentCount(targets)).toBe(1);
    expect(await eraseKeptData(targets)).toBe(true);
    expect(await counts(targets.indexedDB)).toEqual([0, 0, 0, 0, 0]);
    expect(hasKeptData(targets)).toBe(false);
  });

  it("says so when the browser did not erase", async () => {
    const { fake, targets } = browser();
    await fill(targets.indexedDB, ANA);
    keepDataFor("ana@example.test", targets);
    fake.failNextOpen = true;
    expect(await keptUnsentCount(targets)).toBeUndefined();
    fake.failNextTransaction = true;
    expect(await eraseKeptData(targets)).toBe(false);
    expect(hasKeptData(targets)).toBe(true);
  });
});
