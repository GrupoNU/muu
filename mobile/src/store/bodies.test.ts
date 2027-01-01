import { ApiError } from "@muu/core/api/errors";
import type { Email } from "@muu/core/mail/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { emailOf, MailServer, type Message } from "../test/mailServer";
import { ENOUGH_ROOM, MOST_BYTES, SOON, type Conditions } from "./bodies";
import { openDatabase, type Connection } from "./db";
import { MailRows, prepareMail } from "./mail";
import { MailSync, type SyncOptions } from "./sync";

const DAY = 86_400;
const START = Date.parse("2026-12-30T12:00:00Z");
const NOW = START / 1000;

let folder: string;
let connection: Connection;
let rows: MailRows;
let now: number;
let phone: Conditions;
let isMetered: boolean;
let server: MailServer;
let inbox: string;
const open: MailSync[] = [];

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "muu-bodies-"));
  connection = await openDatabase(nodeDriver(), { folder, key: "ab".repeat(32), kind: "mail" });
  await prepareMail(connection);
  rows = new MailRows(connection);
  now = START;
  phone = { free: 10 * ENOUGH_ROOM, saving: false };
  isMetered = false;
  server = new MailServer();
  server.now = () => now;
  inbox = server.folder("Inbox", "inbox");
});
afterEach(async () => {
  for (const sync of open.splice(0)) sync.close();
  await settled();
  await connection.close();
  rmSync(folder, { recursive: true, force: true });
});

async function settled(done: () => boolean = () => true): Promise<void> {
  for (let turns = 0; turns < 20 || !done(); turns += 1) {
    if (turns > 20_000) throw new Error("It does not end");
    await new Promise((resolve) => setImmediate(resolve));
  }
}
const isRunning = (sync: MailSync): boolean => (sync as unknown as { running: boolean }).running;

function begin(options: Partial<SyncOptions> = {}): MailSync {
  const sync = new MailSync({
    accountId: "a1", server, copy: () => Promise.resolve(rows), isMetered: () => isMetered, now: () => now, timer: () => undefined, conditions: () => Promise.resolve(phone), ...options,
  });
  open.push(sync);
  sync.setFront(true);
  return sync;
}
async function quiet(sync: MailSync): Promise<void> {
  await sync.hear();
  await settled(() => !isRunning(sync));
}
const bodies = async (): Promise<readonly string[]> => (await connection.all("SELECT blob FROM body WHERE data <> '' ORDER BY received DESC, blob")).map(({ blob }) => String(blob));
/** Requests for text, and how many since the last time. */
const asked = (): number => {
  const count = server.requests.filter((names) => names.length === 1 && names[0] === "Email/get").length;
  server.requests = [];
  return count;
};
const textOf = (email: Email | undefined): string | undefined => email?.bodyValues?.["1"]?.value;
const row = async (message: Message): Promise<Email> => (await rows.conversationOf(message.id))[0]!;

describe("before somebody opens them", () => {
  it("brings the text of the last thirty days, and nothing of Spam nor of what is older", async () => {
    const spam = server.folder("Spam", "junk");
    const [one, two] = [server.add(inbox, NOW - DAY), server.add(inbox, NOW - 29 * DAY)];
    server.add(inbox, NOW - 31 * DAY);
    server.add(spam, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    expect(await bodies()).toEqual([one.blob, two.blob]);
    asked();
    // Heard again, and nothing to bring.
    await quiet(sync);
    expect(asked()).toBe(0);
    const three = server.add(inbox, NOW);
    server.change((touch) => { touch(three); });
    await quiet(sync);
    expect((await bodies())[0]).toBe(three.blob);
  });

  it("the list comes first, then the text, and what is old of the Inbox at the end", async () => {
    for (let n = 0; n < 450; n += 1) server.add(inbox, NOW - n * DAY);
    const order: string[] = [];
    const sync = begin({ onChange: () => void bodies().then((all) => order.push(`${all.length}`)) });
    await quiet(sync);
    const last = server.requests.map((names) => names.join());
    const [firstText, lastQuery] = [last.indexOf("Email/get"), last.lastIndexOf("Email/query,Email/get,Thread/get")];
    expect(firstText).toBeGreaterThan(1);
    expect(lastQuery).toBeGreaterThan(firstText);
    expect(await bodies()).toHaveLength(31);
  });

  it("the text of the newest messages does not wait for the list of ninety days", async () => {
    server.limits.query = 25;
    for (let n = 0; n < 500; n += 1) server.add(inbox, NOW - n * 60);
    const sync = begin();
    await sync.hear();
    // Each text gives way to whatever else there is to do, so they take a while.
    while (isRunning(sync)) await new Promise((resolve) => setTimeout(resolve, 20));
    const last = server.requests.map((names) => names.join());
    const texts = last.flatMap((names, n) => (names === "Email/get" ? [n] : []));
    const [firstText = 0, twentieth = 0, lastQuery] = [texts[0], texts[SOON / 20 - 1], last.lastIndexOf("Email/query,Email/get,Thread/get")];
    expect(firstText).toBeLessThan(5);
    // One, and a page of the list, by turns.
    expect(twentieth - firstText).toBeGreaterThan(5);
    // The others do.
    expect(texts.filter((n) => n < lastQuery).length).toBeLessThanOrEqual(SOON / 20 + 1);
    expect(await bodies()).toHaveLength(500);
  });

  it("does not go through what is here to find what is missing, and finds also what is missing above", async () => {
    for (let n = 0; n < 100; n += 1) server.add(inbox, NOW - DAY - n * 60);
    const missing = jest.spyOn(rows.contents, "missing");
    const sync = begin();
    await quiet(sync);
    const from = missing.mock.calls.map(([, , , to = Infinity]) => to);
    expect(from.filter((to) => to !== Infinity).length).toBeGreaterThan(2);
    // The last word is of a look at all of them.
    expect(from.at(-1)).toBe(Infinity);
    await connection.batch([["DELETE FROM body WHERE blob = (SELECT blob FROM body ORDER BY received DESC LIMIT 1)"]]);
    server.change((touch) => { touch(server.add(inbox, NOW - 2 * DAY)); });
    await quiet(sync);
    expect(await bodies()).toHaveLength(101);
  });

  it.each<[string, () => void, () => void]>([
    ["little room", () => { phone = { ...phone, free: ENOUGH_ROOM - 1 }; }, () => { phone = { ...phone, free: ENOUGH_ROOM }; }],
    ["a phone that saves battery", () => { phone = { ...phone, saving: true }; }, () => { phone = { ...phone, saving: false }; }],
  ])("brings nothing with %s, and does when that ends", async (_name, spoil, mend) => {
    server.add(inbox, NOW - DAY);
    spoil();
    const sync = begin();
    await quiet(sync);
    expect(sync.status.phase).toBe("equal");
    expect(await bodies()).toEqual([]);
    mend();
    await quiet(sync);
    expect(await bodies()).toHaveLength(1);
  });

  it("brings nothing when it is not known how the phone is, nor when nobody asked for it", async () => {
    server.add(inbox, NOW - DAY);
    await quiet(begin({ conditions: () => Promise.reject(new Error("no")) }));
    const { conditions: _none, ...rest } = { conditions: undefined };
    const plain = new MailSync({ accountId: "a1", server, copy: () => Promise.resolve(rows), now: () => now, timer: () => undefined, ...rest });
    open.push(plain);
    plain.setFront(true);
    await quiet(plain);
    expect(await bodies()).toEqual([]);
  });

  it("nothing while the list moves, and it goes on when it stops", async () => {
    for (let n = 0; n < 5; n += 1) server.add(inbox, NOW - n * DAY);
    const sync = begin();
    sync.setScrolling(true);
    await quiet(sync);
    expect(sync.status.phase).toBe("equal");
    expect(await bodies()).toEqual([]);
    sync.setScrolling(false);
    await settled(() => !isRunning(sync));
    expect(await bodies()).toHaveLength(5);
  });

  it("with data that costs money, seven days; the rest when it does not, or when the person says", async () => {
    for (const days of [1, 6, 8, 20]) server.add(inbox, NOW - days * DAY);
    isMetered = true;
    const sync = begin();
    await quiet(sync);
    expect(await bodies()).toHaveLength(2);
    sync.downloadNow();
    await settled(() => !isRunning(sync));
    expect(await bodies()).toHaveLength(4);
    await connection.all("DELETE FROM body");
    isMetered = false;
    sync.networkChanged();
    await settled(() => !isRunning(sync));
    expect(await bodies()).toHaveLength(4);
  });

  it("does not fill the phone: with no room, what is newer takes the place of what is older, and it ends", async () => {
    // Each one is a megabyte, and a small phone has room for fifty.
    const long = "x".repeat(1024 * 1024 - 2_000);
    for (let n = 0; n < 75; n += 1) {
      const { blob } = server.add(inbox, NOW - DAY - n * 3_600);
      server.texts.set(blob, { bodyValues: { "1": { value: long, isEncodingProblem: false, isTruncated: false } } });
    }
    let count = 0;
    const inner = server.call.bind(server);
    server.call = (calls, signal) => {
      if (calls.length === 1) count += (calls[0]?.[1] as { ids?: string[] }).ids?.length ?? 0;
      return inner(calls, signal);
    };
    const sync = begin({ small: true });
    await quiet(sync);
    const { size } = await rows.contents.room();
    expect(size).toBeLessThanOrEqual(MOST_BYTES.small);
    expect(size).toBeGreaterThan(MOST_BYTES.small * 0.9);
    // And it did not download the rest to throw it away.
    expect(count).toBeLessThan(56);
    asked();
    await quiet(sync);
    expect(asked()).toBe(0);
    const before = await bodies();
    const fresh = server.add(inbox, NOW);
    server.texts.set(fresh.blob, { bodyValues: { "1": { value: "y".repeat(4 * 1024 * 1024 / 3), isEncodingProblem: false, isTruncated: false } } });
    server.change((touch) => { touch(fresh); });
    await quiet(sync);
    expect((await bodies())[0]).toBe(fresh.blob);
    expect((await rows.contents.room()).size).toBeLessThanOrEqual(MOST_BYTES.small + 1024 * 1024);
    expect((await bodies()).slice(1)).toEqual(before.slice(0, (await bodies()).length - 1));
  }, 60_000);

  it("one that makes the server fail does not hold up the others, nor the rounds", async () => {
    const all = Array.from({ length: 8 }, (_none, n) => server.add(inbox, NOW - DAY - n));
    let isPoison = true;
    server.fault = () => undefined;
    const inner = server.call.bind(server);
    server.call = (calls, signal) => {
      const [first] = calls;
      if (isPoison && calls.length === 1 && first?.[0] === "Email/get" && (first[1] as { ids?: string[] }).ids?.includes(all[2]!.id) === true) return Promise.reject(new ApiError("server-error", "500"));
      return inner(calls, signal);
    };
    const sync = begin();
    await quiet(sync);
    expect(sync.status).toMatchObject({ phase: "equal", trouble: undefined });
    expect(await bodies()).toHaveLength(7);
    isPoison = false;
  });

  it("a server that always fails with them is left alone for an hour, and goes on being heard", async () => {
    for (let n = 0; n < 8; n += 1) server.add(inbox, NOW - DAY - n);
    const inner = server.call.bind(server);
    let tries = 0;
    server.call = (calls, signal) => {
      if (calls.length !== 1 || calls[0]?.[0] !== "Email/get") return inner(calls, signal);
      tries += 1;
      return Promise.reject(new ApiError("server-error", "500"));
    };
    const sync = begin();
    await quiet(sync);
    expect(await sync.hear()).toBe(true);
    expect(tries).toBe(3);
    now += 3_600_000;
    await quiet(sync);
    expect(tries).toBe(6);
  });

  it("an answer with the bytes of another message is not kept, and is not asked for again and again", async () => {
    const one = server.add(inbox, NOW - DAY);
    server.texts.set(one.blob, { blobId: "another" });
    // Only of its text: the rounds say the right one.
    const inner = server.call.bind(server);
    server.call = async (calls, signal) => {
      if (calls.length > 1) server.texts.clear();
      else server.texts.set(one.blob, { blobId: "another" });
      return inner(calls, signal);
    };
    const sync = begin();
    await quiet(sync);
    await quiet(sync);
    expect(await bodies()).toEqual([]);
    expect(asked()).toBe(1);
  });

  it("what is not wanted any more goes: thirty days without being opened, erased, or taken for Spam", async () => {
    const spam = server.folder("Spam", "junk");
    const [read, unread, gone, bad] = [NOW - 5 * DAY, NOW - 5 * DAY - 1, NOW, NOW - 1].map((second) => server.add(inbox, second));
    const sync = begin();
    await quiet(sync);
    expect(await bodies()).toHaveLength(4);
    server.change((touch) => {
      gone!.isDead = true;
      bad!.folder = spam;
      touch(gone!);
      touch(bad!);
    });
    await quiet(sync);
    expect(await bodies()).toEqual([read!.blob, unread!.blob]);
    now += 10 * DAY * 1000;
    expect((await sync.read([await row(read!)])).error).toBeUndefined();
    now += 16 * DAY * 1000;
    await quiet(sync);
    expect(await bodies()).toEqual([read!.blob]);
  });
});

it("a copy that is erased and begins again keeps the text of its messages too, under the policy of today", async () => {
  const one = server.add(inbox, NOW - DAY);
  let copy = rows;
  const sync = begin({ copy: () => Promise.resolve(copy) });
  await quiet(sync);
  const other = await openDatabase(nodeDriver(), { folder: mkdtempSync(join(tmpdir(), "muu-again-")), key: "ab".repeat(32), kind: "mail" });
  await prepareMail(other);
  copy = new MailRows(other);
  sync.reset();
  await quiet(sync);
  expect(await other.all("SELECT blob, policy FROM body")).toEqual([{ blob: one.blob, policy: "1" }]);
  sync.close();
  await settled();
  await other.close();
});

describe("a message that somebody opens", () => {
  it("is read from the phone without asking anybody", async () => {
    const one = server.add(inbox, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    asked();
    server.fault = () => "before";
    const { texts, error } = await sync.read([{ ...(await row(one)), keywords: { $flagged: true } }]);
    expect(error).toBeUndefined();
    expect(texts.get(one.id)).toMatchObject({ ...emailOf(one), keywords: { $flagged: true } });
    expect(textOf(texts.get(one.id))).toBe(`<p>${one.blob} by 1</p>`);
    expect(server.requests).toEqual([]);
  });

  it("that is not here comes from the server, and stays", async () => {
    const old = server.add(inbox, NOW - 300 * DAY);
    const sync = begin();
    await quiet(sync);
    expect(await bodies()).toEqual([]);
    const message = await row(old);
    expect(textOf((await sync.read([message])).texts.get(old.id))).toBe(`<p>${old.blob} by 1</p>`);
    server.fault = () => "before";
    expect(textOf((await sync.read([message])).texts.get(old.id))).toBe(`<p>${old.blob} by 1</p>`);
    // And it is not tidied away: it was opened today.
    server.fault = () => undefined;
    await quiet(sync);
    expect(await bodies()).toEqual([old.blob]);
  });

  it("that is not here, without a connection, says so, and the others are read", async () => {
    const [one, old] = [server.add(inbox, NOW - DAY), server.add(inbox, NOW - 300 * DAY)];
    const sync = begin();
    await quiet(sync);
    server.fault = () => "before";
    const { texts, error } = await sync.read([await row(one), await row(old)]);
    expect([...texts.keys()]).toEqual([one.id]);
    expect(error).toBe("network");
  });

  it("of Spam is shown and not kept", async () => {
    const one = server.add(server.folder("Spam", "junk"), NOW - DAY);
    const sync = begin();
    await quiet(sync);
    expect((await sync.read([await row(one)])).texts.size).toBe(1);
    expect(await bodies()).toEqual([]);
  });

  it("whose answer is of another account, or of other bytes, is not shown nor kept", async () => {
    const old = server.add(inbox, NOW - 300 * DAY);
    const sync = begin();
    await quiet(sync);
    const message = await row(old);
    server.spoil = (name, args) => [name, { ...args, accountId: "a2" }];
    const { texts, error } = await sync.read([message]);
    expect([texts.size, error]).toEqual([0, "unknown"]);
    server.spoil = (name, args) => [name, { ...args, list: (args.list as Email[]).map((email) => ({ ...email, blobId: "another" })) }];
    expect((await sync.read([message])).texts.size).toBe(0);
    expect(await bodies()).toEqual([]);
  });
});

describe("when the server cleans in another way", () => {
  it("with two servers behind one name, what the old one cleaned is not kept as if the new one had", async () => {
    const one = server.add(inbox, NOW - DAY);
    const inner = server.call.bind(server);
    let old = 0;
    server.policy = "2";
    server.call = async (calls, signal) => {
      if (calls.length !== 1 || calls[0]?.[0] !== "Email/get" || old >= 2) return inner(calls, signal);
      // The one that was not updated yet answers, and the other one is who says the session.
      old += 1;
      server.policy = "1";
      try {
        return await inner(calls, signal);
      } finally {
        server.policy = "2";
      }
    };
    await quiet(begin());
    expect(old).toBeGreaterThan(0);
    const [body] = await connection.all("SELECT blob, policy, data FROM body");
    expect(body).toMatchObject({ blob: one.blob, policy: "2" });
    expect(String(body?.data)).toContain("by 2<");
  });

  it("nothing kept before is shown, from its first word on; it is brought again", async () => {
    const one = server.add(inbox, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    server.policy = "2";
    await quiet(sync);
    expect(await bodies()).toEqual([one.blob]);
    server.fault = () => "before";
    expect(textOf((await sync.read([await row(one)])).texts.get(one.id))).toBe(`<p>${one.blob} by 2</p>`);
  });

  it("an answer that comes with another word than the one the phone heard is shown, and not kept", async () => {
    const old = server.add(inbox, NOW - 300 * DAY);
    const sync = begin();
    await quiet(sync);
    server.policy = "2";
    expect(textOf((await sync.read([await row(old)])).texts.get(old.id))).toBe(`<p>${old.blob} by 2</p>`);
    expect(await bodies()).toEqual([]);
  });

  it("while it brings some, they are asked for again, and none is passed over", async () => {
    server.add(inbox, NOW - DAY);
    const inner = server.call.bind(server);
    server.call = (calls, signal) => {
      if (calls.length === 1 && calls[0]?.[0] === "Email/get") server.policy = "2";
      return inner(calls, signal);
    };
    await quiet(begin());
    expect(await connection.all("SELECT policy FROM body")).toEqual([{ policy: "2" }]);
  });

  it("whoever opens a message as the app starts waits to know it, and never sees the old one", async () => {
    const one = server.add(inbox, NOW - DAY);
    const before = begin();
    await quiet(before);
    before.close();
    server.policy = "2";
    const message = await row(one);
    // It hears the session, and nothing else for now.
    let isDown = false;
    server.fault = () => (isDown ? "before" : undefined);
    const session = server.session.bind(server);
    server.session = async () => {
      const said = await session();
      isDown = true;
      return said;
    };
    const { texts, error } = await begin().read([message]);
    expect(texts.size).toBe(0);
    expect(error).toBe("network");
  });

  it("coming back after a while is as starting: what was heard before does not count", async () => {
    const one = server.add(inbox, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    const message = await row(one);
    sync.setFront(false);
    await settled();
    server.policy = "2";
    sync.setFront(true);
    expect(textOf((await sync.read([message])).texts.get(one.id))).toBe(`<p>${one.blob} by 2</p>`);
    // And without a server it waits once, and not for ever.
    await settled(() => !isRunning(sync));
    server.fault = () => "before";
    sync.setFront(false);
    await settled();
    sync.setFront(true);
    expect((await sync.read([message])).texts.size).toBe(1);
  });

  it("who has a message open is told, once", async () => {
    server.add(inbox, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    let told = 0;
    const stop = sync.onRenewed(() => (told += 1));
    await quiet(sync);
    expect(told).toBe(0);
    server.policy = "2";
    await quiet(sync);
    await quiet(sync);
    expect(told).toBe(1);
    stop();
    server.policy = "3";
    await quiet(sync);
    expect(told).toBe(1);
  });

  it("without a connection, what the phone knows is what it was told last", async () => {
    const one = server.add(inbox, NOW - DAY);
    const before = begin();
    await quiet(before);
    before.close();
    server.fault = () => "before";
    const after = begin();
    expect((await after.read([await row(one)])).texts.size).toBe(1);
  });

  it("an answer that was on its way is shown or not, but not kept as if it were of the new one", async () => {
    const old = server.add(inbox, NOW - 300 * DAY);
    const sync = begin();
    await quiet(sync);
    const message = await row(old);
    server.between = (name) => {
      if (name === "Email/get") server.policy = "2";
    };
    await sync.read([message]);
    server.between = () => undefined;
    // What it is asked for later says the policy of that moment.
    await quiet(sync);
    const all = await connection.all("SELECT policy, data FROM body");
    for (const { policy, data } of all) expect(String(data)).toContain(`by ${policy}<`);
  });
});

it("after the server says no to the session, nothing of the phone is given, also when the network fails later, until it says yes", async () => {
  const one = server.add(inbox, NOW - DAY);
  const sync = begin();
  await quiet(sync);
  const message = await row(one);
  expect((await sync.read([message])).texts.size).toBe(1);
  const [call, session] = [server.call.bind(server), server.session.bind(server)];
  let answer: "invalid-credentials" | "network" | undefined = "invalid-credentials";
  const refusing = <T,>(work: () => Promise<T>): Promise<T> => (answer === undefined ? work() : Promise.reject(new ApiError(answer, "no")));
  server.call = (calls, signal) => refusing(() => call(calls, signal));
  server.session = () => refusing(session);
  await quiet(sync);
  expect(sync.isShut).toBe(true);
  expect(await sync.read([message])).toMatchObject({ texts: new Map(), error: "invalid-credentials" });
  answer = "network";
  await quiet(sync);
  expect(sync.status.trouble).toBe("network");
  expect([sync.isSound, (await sync.read([message])).texts.size]).toEqual([false, 0]);
  answer = undefined;
  await quiet(sync);
  expect([sync.isShut, (await sync.read([message])).texts.size]).toEqual([false, 1]);
  sync.close();
  answer = "network";
  expect((await sync.read([message])).texts.size).toBe(0);
});

it("a conversation of the phone is what there is only when nothing is left to hear", async () => {
  server.add(inbox, NOW - DAY);
  const sync = begin();
  expect(sync.isSound).toBe(false);
  await quiet(sync);
  expect(sync.isSound).toBe(true);
  const heard = sync.hear();
  expect(sync.isSound).toBe(false);
  await heard;
  await settled(() => !isRunning(sync));
  server.fault = () => "before";
  await quiet(sync);
  // Without a connection it is the best there is.
  expect(sync.isSound).toBe(true);
  sync.close();
  expect(sync.isSound).toBe(false);
});

describe("the words of what left", () => {
  const isLeft = async (): Promise<boolean> => (await rows.meta("wordsLeft")) !== undefined;
  const erase = (message: Message): void => {
    server.change((touch) => {
      message.isDead = true;
      touch(message);
    });
  };

  it("leave the file when there is nothing to download, and a folder that became Spam is followed", async () => {
    const [first, second] = [1, 2].map((n) => server.add(inbox, NOW - n * DAY)) as [Message, Message];
    const other = server.folder("Other");
    const third = server.add(other, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    erase(first);
    await quiet(sync);
    expect(await isLeft()).toBe(false);
    server.change(() => {
      server.data.folders = server.data.folders.map((folder) => (folder.id === other ? { ...folder, role: "junk" } : folder));
    });
    await quiet(sync);
    const having = async () => (await connection.all("SELECT m.id FROM words_docsize d JOIN message m ON m.pk = d.id")).map(({ id }) => id);
    expect(await having()).toEqual([second.id]);
    expect(await bodies()).toEqual([second.blob]);
    expect(third.isDead).toBe(false);
    // That is not erased for good: it waits.
    expect(await isLeft()).toBe(true);
    now += 6 * 3_600_000;
    await quiet(sync);
    expect(await isLeft()).toBe(false);
  });

  it("do not wait for a network that costs nothing", async () => {
    for (let n = 0; n < 5_300; n += 1) server.add(inbox, NOW - 60 - n);
    server.most = 1e9;
    isMetered = true;
    // Not their texts: only the list.
    phone = { ...phone, saving: true };
    const sync = begin();
    await quiet(sync);
    expect(sync.status.waitsForWifi).toBe(true);
    erase(server.live()[0]!);
    await quiet(sync);
    expect([sync.status.waitsForWifi, await isLeft()]).toEqual([true, false]);
  }, 60_000);

  it("take turns with a mailbox that is still being filled, once they waited for a day", async () => {
    const message = server.add(inbox, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    // An index that takes several steps.
    await rows.write({ emails: Array.from({ length: 4_000 }, (_, n) => ({ id: `p${n}`, blobId: `p${n}`, mailboxIds: { [inbox]: true }, receivedAt: "2026-12-29T12:00:00Z", subject: `v${(n * 7_919) % 99_991}`, preview: `z${(n * 104_729) % 999_983} y${(n * 1_299_709) % 9_999_991}` })) });
    await rows.write({ gone: [message.id] });
    phone = { ...phone, saving: true };
    const other = server.folder("Other");
    for (let n = 0; n < 3_000; n += 1) server.add(other, NOW - n);
    const steps: string[] = [];
    const forget = rows.forgetWords.bind(rows);
    jest.spyOn(rows, "forgetWords").mockImplementation(async (...asked) => {
      const did = await forget(...asked);
      if (did) steps.push("words");
      return did;
    });
    server.between = (name) => {
      if (name === "Email/query") steps.push("page");
    };
    await rows.forgetWords(NOW - 2 * DAY, false);
    await quiet(sync);
    // The server never had those, and they went meanwhile: another hour.
    now += 3_600_000;
    await quiet(sync);
    expect(await isLeft()).toBe(false);
    const [from, to] = [steps.indexOf("words"), steps.lastIndexOf("words")];
    expect(steps.slice(from, to + 1)).toContain("page");
  });

  it("leave without a network too, and who waits for an answer has it before", async () => {
    const message = server.add(inbox, NOW - DAY);
    const sync = begin();
    await quiet(sync);
    server.fault = () => "before";
    sync.close();
    const next = begin();
    await rows.write({ gone: [message.id] });
    expect(await isLeft()).toBe(true);
    expect(await next.hear()).toBe(false);
    await settled(() => !isRunning(next));
    expect(await isLeft()).toBe(false);
  });
});

it("gives nothing back to the phone while its disk is full, and does when it has room", async () => {
  const said: string[] = [];
  const ask = connection.all.bind(connection);
  jest.spyOn(connection, "all").mockImplementation((sql, params) => {
    said.push(sql);
    return ask(sql, params);
  });
  const isGiven = (): boolean => said.some((sql) => sql.includes("incremental_vacuum"));
  rows.isTight = true;
  await rows.shrink();
  expect(isGiven()).toBe(false);
  const sync = begin();
  await quiet(sync);
  expect(rows.isTight).toBe(false);
  await rows.shrink();
  expect(isGiven()).toBe(true);
});
