import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { MemoryStores } from "../test/stores";
import { comesBackAs, Keeper, type Owner } from "./keeper";

const SERVER = "https://mail.example.com";
const ANA = "ana@example.com";
const DAY = 24 * 60 * 60_000;
const START = 20_000 * DAY + 5 * 60 * 60_000;

let now: number;
let stores: MemoryStores;
let owners: Owner[];
let keeper: Keeper;

const owner = (change: Partial<Owner> = {}): Owner => ({
  id: "s1", server: SERVER, address: ANA, ended: false, canHear: true, validAt: now, ...change,
});

/** Another process, with what the phone keeps. */
async function restart(): Promise<void> {
  let count = Math.floor(Math.random() * 1e6);
  keeper = new Keeper({
    stores,
    random: () => `store${(count += 1)}`,
    now: () => now,
    owners: () => owners,
    remember: (id, change) => {
      owners = owners.map((one) => (one.id === id ? { ...one, ...change } : one));
      return Promise.resolve();
    },
  });
  await keeper.start();
}

beforeEach(() => {
  now = START;
  stores = new MemoryStores();
  stores.now = () => now;
  owners = [owner()];
});

/** A phone where Ana has mail, and a letter that did not leave. */
async function writing(): Promise<string> {
  await restart();
  await keeper.listed("s1", [{ id: "a1", address: ANA }]);
  const store = owners[0]?.store ?? "";
  stores.plant(store, "a1");
  return store;
}

const setAside = (): string => stores.writing()[0]?.match(/^aside:([^/]+)/)?.[1] ?? "";

/**
 * The library makes the folder of a database that is not there. So one is opened in the line
 * of the keeper, or what an order erased could come back.
 */
it("nothing outside of the keeper opens a database", () => {
  const root = join(__dirname, "..");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));
  const withWords = (words: RegExp): string[] =>
    files.filter((name) => words.test(readFileSync(join(root, name), "utf8"))).map((name) => name.replaceAll("\\", "/")).sort();
  expect(files.length).toBeGreaterThan(100);
  expect(withWords(/\bopenDatabase\b/)).toEqual(["store/db.ts", "store/keeper.ts"]);
  expect(withWords(/op-engineering/).filter((name) => name !== "store/opSqlite.ts")).toEqual([]);
  expect(withWords(/\bopSqlite\b/).filter((name) => !["store/opSqlite.ts", "store/db.ts", "accounts/phone.ts"].includes(name))).toEqual([]);
  // Inside of it, only what runs in its line does.
  const source = readFileSync(join(root, "store", "keeper.ts"), "utf8");
  expect(source.match(/openDatabase\(/g)).toHaveLength(4);
});

describe("each sign-in has a store", () => {
  it("makes it once, and finds it again", async () => {
    const store = await writing();
    expect(store).not.toBe("");
    await restart();
    expect(owners[0]?.store).toBe(store);
    expect([...stores.held.keys()]).toEqual([store]);
    expect(stores.writing()).toEqual([`${store}/a1/own.db`]);
  });

  it("does nothing with one that was cut before its record said so", async () => {
    stores.held.set("half", { key: "half", server: SERVER, address: ANA, accounts: [], files: new Map() });
    await restart();
    expect(stores.held.has("half")).toBe(false);
    expect(stores.aside.size).toBe(0);
  });
});

describe("what is only deduced does not erase what somebody was writing", () => {
  it.each(["stores", "open", "setAside"] as const)("leaves all as it was when %s fails", async (call) => {
    const store = await writing();
    owners = call === "open" ? owners : [];
    stores.failing.add(call);
    await restart();
    expect(stores.writing()).toEqual([`${store}/a1/own.db`]);
    expect(stores.copies()).toEqual([`${store}/a1`]);
    expect(stores.keys.has(store)).toBe(true);
  });

  it("sets aside a store whose record is gone, as when the vault answers that there is none", async () => {
    const store = await writing();
    owners = [];
    await restart();
    expect(stores.writing()).toEqual([expect.stringMatching(/^aside:.+\/a1\/own\.db$/)]);
    expect(stores.keys.has(store)).toBe(true);
    expect(stores.ordered.size).toBe(0);
  });

  it("sets aside a store whose key is gone, and begins another", async () => {
    const store = await writing();
    stores.keys.delete(store);
    await restart();
    expect(stores.writing()).toEqual([expect.stringMatching(/^aside:/)]);
    expect(owners[0]?.store).not.toBe(store);
    expect((await stores.open(owners[0]?.store ?? "")).status).toBe("open");
  });

  it("takes an account for gone the second time that it is not listed, a minute later", async () => {
    const store = await writing();
    await keeper.listed("s1", []);
    now += 59_000;
    await keeper.listed("s1", []);
    expect(stores.copies()).toEqual([`${store}/a1`]);
    now += 2_000;
    await keeper.listed("s1", []);
    expect(stores.copies()).toEqual([]);
    expect(stores.writing()).toEqual([expect.stringMatching(/^aside:/)]);
  });

  it("starts counting again when it was listed in between", async () => {
    const store = await writing();
    await keeper.listed("s1", []);
    now += 50_000;
    await keeper.listed("s1", [{ id: "a1", address: ANA }]);
    now += 50_000;
    await keeper.listed("s1", []);
    expect(stores.writing()).toEqual([`${store}/a1/own.db`]);
  });

  it("does not mix two mailboxes that had the same id", async () => {
    const store = await writing();
    await keeper.listed("s1", [{ id: "a1", address: "help@example.com" }]);
    expect(stores.writing()).toEqual([expect.stringMatching(/^aside:/)]);
    const opened = await stores.open(store);
    expect(opened.status === "open" && opened.accounts).toMatchObject([{ id: "a1", address: "help@example.com", own: expect.stringMatching(/b3$/) }]);
  });

  it("erases nothing of a session that ended", async () => {
    const store = await writing();
    owners = [owner({ store, ended: true })];
    await restart();
    now += 80 * DAY;
    await restart();
    expect(stores.writing()).toEqual([`${store}/a1/own.db`]);
    expect(stores.copies()).toEqual([`${store}/a1`]);
  });
});

describe("the downloaded copy, ninety days after the last answer to a valid session", () => {
  it.each([false, true])("goes, and the writing stays (session ended: %s)", async (ended) => {
    const store = await writing();
    owners = [owner({ store, ended, validAt: now })];
    now += 90 * DAY - 1;
    await restart();
    expect(stores.copies()).toEqual([`${store}/a1`]);
    now += 1;
    await restart();
    expect(stores.copies()).toEqual([]);
    expect(stores.writing()).toEqual([`${store}/a1/own.db`]);
    expect(stores.keys.has(store)).toBe(true);
  });

  it("counts from the last valid answer", async () => {
    const store = await writing();
    now += 60 * DAY;
    await keeper.listed("s1", [{ id: "a1", address: ANA }]);
    now += 60 * DAY;
    await restart();
    expect(stores.copies()).toEqual([`${store}/a1`]);
  });

  it("does not count from the beginning of time for a sign-in from before", async () => {
    const store = await writing();
    owners = [{ ...owner({ store }), validAt: undefined }];
    await restart();
    expect(stores.copies()).toEqual([`${store}/a1`]);
    expect(owners[0]?.validAt).toBe(now);
  });
});

describe("an order to erase", () => {
  it("is written down before anything goes", async () => {
    await writing();
    const erasure = await keeper.order(owners[0] ?? owner(), "wipe");
    expect(stores.writing()).toHaveLength(1);
    expect(stores.ordered.size).toBe(1);
    expect(await keeper.carryOut(erasure)).toBe(true);
    expect(stores.writing()).toEqual([]);
    expect(stores.ordered.size).toBe(1);
    await keeper.finish(erasure);
    expect(stores.ordered.size).toBe(0);
  });

  it("reaches a store whose key was lost before, and one without a record", async () => {
    const store = await writing();
    stores.keys.delete(store);
    await restart();
    await stores.create("nobody", SERVER, ANA.toUpperCase());
    stores.plant("nobody", "a1");
    expect(stores.writing()).toHaveLength(2);
    const erasure = await keeper.order(owners[0] ?? owner(), "wipe");
    await keeper.carryOut(erasure);
    expect(stores.writing()).toEqual([]);
  });

  it("does not reach another address, another server nor another sign-in", async () => {
    await writing();
    owners.push(owner({ id: "s2", address: "luis@example.com" }), owner({ id: "s3", server: "https://mail.other.example" }), owner({ id: "s4" }));
    await restart();
    const theirs = owners.slice(1).map(({ store }) => store ?? "");
    for (const store of theirs) stores.plant(store, "a1");
    await keeper.carryOut(await keeper.order(owners[0] ?? owner(), "removed"));
    expect(stores.writing()).toEqual(theirs.map((store) => `${store}/a1/own.db`));
  });

  it("is carried out also when it cannot be written down, as with a full disk", async () => {
    await writing();
    stores.failing.add("order");
    expect(await keeper.carryOut(await keeper.order(owners[0] ?? owner(), "wipe"))).toBe(true);
    expect(stores.writing()).toEqual([]);
  });

  it("goes as far as it can when the rest cannot be looked for, and is not over until it is", async () => {
    const store = await writing();
    stores.keys.delete(store);
    await restart();
    stores.plant(owners[0]?.store ?? "", "a1");
    expect(stores.writing()).toHaveLength(2);

    stores.failing.add("targets").add("asidesOf");
    const erasure = await keeper.order(owners[0] ?? owner(), "wipe");
    expect(await keeper.carryOut(erasure)).toBe(false);
    expect(stores.writing()).toEqual([expect.stringMatching(/^aside:/)]);
    await keeper.finish(erasure);
    expect(stores.ordered.size).toBe(1);

    stores.failing.clear();
    expect(await keeper.carryOut(erasure)).toBe(true);
    expect(stores.writing()).toEqual([]);
    await keeper.finish(erasure);
    expect(stores.ordered.size).toBe(0);
  });

  it("says that it could not when something is left", async () => {
    await writing();
    stores.stuck = true;
    expect(await keeper.carryOut(await keeper.order(owners[0] ?? owner(), "wipe"))).toBe(false);
  });
});

describe("a store is a name of ours", () => {
  it.each(["", "..", "../one", "a/b", ".aside"])("and %p in a record is no store", async (store) => {
    await writing();
    owners = [owner({ id: "s2", address: "luis@example.com", store }), ...owners];
    const [bad = owner()] = owners;
    stores.failing.add("targets");
    const erasure = await keeper.order(bad, "wipe");
    expect(erasure).toMatchObject({ stores: [], asides: [] });
    expect(await keeper.carryOut({ stores: [store], asides: [] })).toBe(false);
    expect(await keeper.carryOut({ stores: [], asides: [store] })).toBe(false);
    expect(stores.writing()).toHaveLength(1);
    stores.failing.clear();
    await restart();
    expect(owners[0]?.store).toMatch(/^store/);
  });
});

describe("a sign-in that leaves while its store is being looked at", () => {
  it.each(["open", "create", "account"] as const)("gets none, and leaves none behind (at %s)", async (call) => {
    const store = await writing();
    if (call === "create") owners = [{ ...owner(), store: undefined }];
    const made = jest.spyOn(stores, "create");
    const real = stores[call] as (...what: string[]) => Promise<unknown>;
    // The person takes the account off right now, and its order was carried out.
    const leave = (): void => {
      owners = [];
      stores.held.delete(store);
      stores.keys.delete(store);
    };
    Object.assign(stores, {
      [call]: async (...what: string[]) => {
        if (call === "open") leave();
        const said = await real(...what);
        leave();
        return said;
      },
    });
    await keeper.listed("s1", [{ id: "a1", address: ANA }, { id: "a2", address: ANA }]);
    expect([...stores.held.keys()]).toEqual([]);
    expect([...stores.keys]).toEqual([]);
    // Nor for a moment, when it was known before.
    expect(made.mock.calls.length).toBe(call === "create" ? 1 : 0);
  });
});

describe("a server with a slow clock", () => {
  const SLOW = "https://slow.example";

  it("does not keep the copy of another account", async () => {
    const store = await writing();
    owners = [owner({ store, validAt: now }), owner({ id: "slow", server: SLOW })];
    now += 91 * DAY;
    keeper.heardDate("slow", now - 1000 * DAY);
    await keeper.start();
    expect(stores.copies()).toEqual([]);
  });

  it("does not hold up what was set aside when another one agrees with the phone", async () => {
    await writing();
    owners = [];
    await restart();
    owners = [owner({ id: "slow", server: SLOW }), owner({ id: "good", server: "https://good.example" })];
    for (const day of [91, 1]) {
      now += day * DAY;
      keeper.heardDate("good", now);
      keeper.heardDate("slow", now - 1000 * DAY);
      await keeper.start();
    }
    expect(stores.writing()).toEqual([]);
  });
});

describe("a clock put forward after a sign-in left", () => {
  it("is known by the server of the one that stays, whatever the other said before", async () => {
    await writing();
    owners = [];
    await restart();
    owners = [owner({ id: "left", server: "https://left.example" }), owner({ id: "stays", server: "https://stays.example" })];
    keeper.heardDate("left", now);
    owners = owners.slice(1);
    for (const day of [400, 1]) {
      now += day * DAY;
      keeper.heardDate("stays", now - 400 * DAY);
      await keeper.start();
    }
    expect(stores.writing()).toHaveLength(1);
  });
});

describe("what was set aside", () => {
  async function lostRecord(): Promise<string> {
    await writing();
    owners = [];
    await restart();
    return setAside();
  }

  it("is opened only by an open session of that server and address, answered in this process", async () => {
    const name = await lostRecord();
    expect(await keeper.mayOpen(name)).toBe(false);
    const others: Partial<Owner>[] = [{ address: "luis@example.com" }, { server: "https://mail.other.example" }];
    for (const other of others) {
      owners = [owner(other)];
      await keeper.listed("s1", []);
      expect(await keeper.mayOpen(name)).toBe(false);
    }
    owners = [owner({ id: "s2" })];
    expect(await keeper.mayOpen(name)).toBe(false);
    await keeper.listed("s2", []);
    expect(await keeper.mayOpen(name)).toBe(true);
    owners = [owner({ id: "s2", ended: true })];
    expect(await keeper.mayOpen(name)).toBe(false);
    owners = [owner({ id: "s2" })];
    await keeper.ended("s2");
    expect(await keeper.mayOpen(name)).toBe(false);
  });

  it("is erased by whoever says so, with no session", async () => {
    const name = await lostRecord();
    expect(await keeper.eraseAside(name)).toBe(true);
    expect(stores.writing()).toEqual([]);
  });

  /** Opens the app on each of these days, counted from now. */
  async function useOn(...days: number[]): Promise<void> {
    const from = now;
    for (const day of days) {
      now = from + day * DAY;
      await restart();
    }
  }

  it("ends thirty days after telling, with three days of use, and not before", async () => {
    const name = await lostRecord();
    owners = [owner({ id: "s2" })];
    await keeper.listed("s2", []);
    await keeper.told(name);
    await keeper.told(name);
    await useOn(0, 1, 2, 29);
    expect(stores.writing()).toHaveLength(1);
    await useOn(1);
    expect(stores.writing()).toEqual([]);
  });

  it("does not begin to end because somebody else saw the notice, who is told no name", async () => {
    const name = await lostRecord();
    for (const others of [[], [owner({ id: "s2", ended: true })], [owner({ id: "s2" })], [owner({ id: "s3", address: "eva@example.com" })]]) {
      owners = others;
      await keeper.told(name);
      expect(await keeper.access(name)).not.toHaveProperty("address");
    }
    expect([...stores.aside.values()].map(({ about }) => about.shown)).toEqual([0]);
    owners = [owner({ id: "s2" })];
    await useOn(0, 1, 2, 40);
    expect(stores.writing()).toHaveLength(1);
  });

  it("does not count days on which nobody opened the app", async () => {
    const name = await lostRecord();
    owners = [owner({ id: "s2" })];
    await keeper.listed("s2", []);
    await keeper.told(name);
    await useOn(40, 41);
    expect(stores.writing()).toHaveLength(1);
    await useOn(1);
    expect(stores.writing()).toEqual([]);
  });

  it("does not end while nobody was told and an order could still come", async () => {
    await lostRecord();
    owners = [owner({ id: "s2", ended: true })];
    await useOn(100, 101, 300);
    expect(stores.writing()).toHaveLength(1);
  });

  it("ends at ninety days if no order can come, on the second day that it is true", async () => {
    await lostRecord();
    await useOn(89);
    await useOn(1);
    expect(stores.writing()).toHaveLength(1);
    await restart();
    expect(stores.writing()).toHaveLength(1);
    await useOn(1);
    expect(stores.writing()).toEqual([]);
  });

  it("survives a clock that was put forward and corrected, or that a server contradicts", async () => {
    await lostRecord();
    const real = now;
    now = real + 365 * DAY;
    await restart();
    now = real + DAY;
    await restart();
    now = real + 365 * DAY;
    await restart();
    expect(stores.writing()).toHaveLength(1);

    now = real + 2 * DAY;
    await restart();
    for (const day of [366, 367, 368]) {
      now = real + day * DAY;
      await restart();
      keeper.heardDate("any", real + 2 * DAY);
      await keeper.asides();
    }
    expect(stores.writing()).toHaveLength(1);
  });

  it("does not end because a server is ahead", async () => {
    await lostRecord();
    // An app that stays open for days, with a server whose clock runs fast.
    for (let day = 1; day <= 3; day += 1) {
      now += DAY;
      keeper.heardDate("any", now + (500 + 2 * day) * DAY);
      await keeper.asides();
    }
    expect(stores.writing()).toHaveLength(1);
  });

  it("stays when it cannot be known who could hear about it", async () => {
    await lostRecord();
    owners = [owner({ id: "s2" })];
    stores.failing.add("asidesOf");
    await useOn(100, 101);
    expect(stores.writing()).toHaveLength(1);
  });

  it("comes back as a draft after a day, or when nobody could be asked", () => {
    const aside = { since: START };
    expect(comesBackAs(aside, START + DAY, true)).toBe("itWas");
    expect(comesBackAs(aside, START + DAY + 60_000, true)).toBe("draft");
    expect(comesBackAs(aside, START + 1, false)).toBe("draft");
    expect(comesBackAs(aside, START - 1, true)).toBe("draft");
  });
});

it("a clock that was ahead does not stretch the ninety days once the server says the time", async () => {
  now = START + 365 * DAY;
  owners = [owner({ validAt: undefined })];
  await restart();
  expect(owners[0]?.validAt).toBe(now);
  keeper.heardDate("s1", START);
  await keeper.listed("s1", [{ id: "a1", address: ANA }]);
  expect(owners[0]?.validAt).toBe(START);
  // And with the clock put right, the silence counts from when it was.
  now = START + 91 * DAY;
  await restart();
  expect(keeper.locked("s1")).toBe(true);
});

describe("opening a database", () => {
  /** Folders that were opened, and connections that are open. */
  let opened: string[];
  let open: number;
  /** While the library opens one. */
  let meanwhile: () => void;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "muu-keeper-"));
    [opened, open] = [[], 0];
    meanwhile = () => undefined;
  });

  let beforeClose: Promise<void> | undefined;
  afterEach(() => {
    beforeClose = undefined;
  });

  const withDriver = async (): Promise<void> => {
    keeper = new Keeper({
      stores,
      driver: (folder, file, key) => {
        opened.push(folder);
        open += 1;
        meanwhile();
        return nodeDriver()(root, `${opened.length}.${file}`, key).then((connection) => ({
          ...connection,
          close: async () => {
            await beforeClose;
            open -= 1;
            return connection.close();
          },
        }));
      },
      random: () => "another",
      now: () => now,
      owners: () => owners,
      remember: (id, change) => {
        owners = owners.map((one) => (one.id === id ? { ...one, ...change } : one));
        return Promise.resolve();
      },
    });
    await keeper.start();
  };

  it("is for an account of a sign-in that is there, and once", async () => {
    await writing();
    await withDriver();
    const first = await keeper.open("s1", "a1");
    expect((await keeper.open("s1", "a1")).own).toBe(first.own);
    expect(open).toBe(1);
    await expect(keeper.open("s1", "a9")).rejects.toMatchObject({ trouble: "closed" });
    await expect(keeper.open("s9", "a1")).rejects.toMatchObject({ trouble: "closed" });
    expect(opened).toHaveLength(1);
  });

  it("the copy opens twice, and goes and begins again without touching what was written", async () => {
    await writing();
    await withDriver();
    const { own } = await keeper.open("s1", "a1");
    const mail = await keeper.openMail("s1", "a1");
    expect(mail.reader).not.toBe(mail.writer);
    expect(open).toBe(3);
    expect(stores.copies()).toHaveLength(1);
    await keeper.eraseMail("s1", "a1");
    expect(stores.copies()).toEqual([]);
    expect(open).toBe(1);
    expect(keeper.openNow("s1", "a1")).toBe(own);
    await keeper.openMail("s1", "a1");
    await keeper.ended("s1");
    expect(open).toBe(0);
    await expect(keeper.openMail("s9", "a1")).rejects.toMatchObject({ trouble: "closed" });
  });

  it("a copy that was asked to close while somebody waited for it is not opened next to it", async () => {
    await writing();
    await withDriver();
    let end: () => void = () => undefined;
    beforeClose = new Promise((resolve) => {
      end = resolve;
    });
    const told: string[] = [];
    keeper.watchCopies({ leaving: () => undefined, available: (...account) => told.push(account.join("/")) });
    const first = keeper.openMail("s1", "a1");
    // It is in the line, and not open yet.
    await Promise.resolve();
    await Promise.resolve();
    const [, , next] = await Promise.allSettled([first, keeper.closeMail("s1", "a1"), keeper.openMail("s1", "a1")]);
    expect(next).toMatchObject({ status: "rejected", reason: { trouble: "busy" } });
    expect(opened).toHaveLength(2);
    expect(told).toEqual([]);
    end();
    for (let n = 0; n < 1_000 && told.length === 0; n += 1) await new Promise((resolve) => setImmediate(resolve));
    // Whoever went on without it is told, or it would wait for a pause to end.
    expect(told).toEqual(["s1/a1"]);
  });

  it("says that one that took long to close ended, to whoever got tired of waiting", async () => {
    await writing();
    await withDriver();
    let end: () => void = () => undefined;
    beforeClose = new Promise((resolve) => {
      end = resolve;
    });
    const told: string[] = [];
    keeper.watchCopies({ leaving: () => undefined, available: (...account) => told.push(account.join("/")) });
    await keeper.openMail("s1", "a1");
    await keeper.closeMail("s1", "a1");
    await expect(keeper.openMail("s1", "a1")).rejects.toMatchObject({ trouble: "busy" });
    expect(told).toEqual([]);
    end();
    for (let n = 0; n < 1_000 && told.length === 0; n += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(told).toEqual(["s1/a1"]);
    await keeper.openMail("s1", "a1");
    expect(told).toHaveLength(1);
  }, 15_000);

  it("says once that it opens, when it did not the last time", async () => {
    await writing();
    await withDriver();
    const told: string[] = [];
    keeper.watchCopies({ leaving: () => undefined, available: (...account) => told.push(account.join("/")) });
    stores.failing.add("asides");
    for (const _ of [1, 2]) await expect(keeper.open("s1", "a1")).rejects.toMatchObject({ trouble: "unknown" });
    expect(told).toEqual([]);
    stores.failing.clear();
    for (const _ of [1, 2]) await keeper.open("s1", "a1");
    expect(told).toEqual(["s1/a1"]);
  });

  it("a copy that cannot close is not deleted, and is not given to anybody again", async () => {
    await writing();
    await withDriver();
    const mail = await keeper.openMail("s1", "a1");
    const close = mail.reader.close.bind(mail.reader);
    Object.assign(mail.reader, { close: () => Promise.reject(new Error("busy")) });
    await expect(keeper.eraseMail("s1", "a1")).rejects.toMatchObject({ trouble: "closed" });
    expect(stores.copies()).toHaveLength(1);
    // It ended, and will not touch the files any more.
    expect((await keeper.openMail("s1", "a1")).writer).not.toBe(mail.writer);
    expect(opened).toHaveLength(4);
    Object.assign(mail.reader, { close });
    await mail.reader.close();
  });

  it("does not happen when the id is of another address by now", async () => {
    await writing();
    owners = [owner({ store: owners[0]?.store, accounts: [{ id: "a1", address: "help@example.com" }] })];
    await withDriver();
    await expect(keeper.open("s1", "a1")).rejects.toMatchObject({ trouble: "closed" });
    expect(opened).toEqual([]);
  });

  it("does not happen when the account was taken off while its keys were made", async () => {
    await writing();
    const store = owners[0]?.store ?? "";
    owners = [owner({ store, accounts: [{ id: "a2", address: "help@example.com" }] })];
    await withDriver();
    const { account } = stores;
    stores.account = (...what) => {
      owners = [];
      return account(...what);
    };
    await expect(keeper.open("s1", "a2")).rejects.toMatchObject({ trouble: "closed" });
    expect(opened).toEqual([]);
  });

  it("leaves nothing open when the session ended while it opened", async () => {
    await writing();
    await withDriver();
    meanwhile = () => {
      owners = owners.map((one) => ({ ...one, ended: true }));
    };
    await expect(keeper.open("s1", "a1")).rejects.toMatchObject({ trouble: "closed" });
    expect([opened.length, open]).toEqual([1, 0]);
    expect(keeper.openNow("s1", "a1")).toBeUndefined();
  });

  it("never touches what was set aside for whoever has no right to see it, not even to count", async () => {
    await writing();
    await withDriver();
    await keeper.listed("s1", [{ id: "a1", address: "help@example.com" }]);
    const name = setAside();
    const look = jest.fn(() => Promise.resolve(true));
    const mine = owners;
    for (const others of [[], [owner({ ended: true })], [owner({ address: "eva@example.com" })], [owner({ server: "https://other.example.com" })], [owner({ id: "s2" })]]) {
      owners = others;
      await expect(keeper.withAside(name, look)).rejects.toMatchObject({ trouble: "closed" });
      expect((await keeper.access(name)).access).not.toBe("open");
    }
    expect(opened).toEqual([]);
    expect(look).not.toHaveBeenCalled();
    owners = mine;
    expect(await keeper.withAside(name, look)).toBe(true);
    expect([opened.length, open]).toEqual([1, 0]);
  });
});
