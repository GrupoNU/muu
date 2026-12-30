import { ApiError } from "@muu/core/api/errors";
import type { Email } from "@muu/core/mail/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { emailOf, MailServer, randomOf, type Message } from "../test/mailServer";
import { openDatabase, StoreError, type Connection } from "./db";
import { MailRows, prepareMail, type Walk } from "./mail";
import { MailSync, WINDOW_DAYS, type SyncOptions } from "./sync";

const DAY = 86_400_000;
const START = Date.parse("2026-12-30T12:00:00Z");
/** How many random stories. A long run asks for more. */
const SEEDS = Number(process.env.MUU_SEEDS ?? 25);
const FIRST_SEED = Number(process.env.MUU_SEED ?? 0);

const benches: PhoneBench[] = [];
afterEach(async () => {
  for (const bench of benches.splice(0)) await bench.end();
});

/** A phone with its copy, its clock and its server. */
class PhoneBench {
  now = START;
  sync!: MailSync;
  rows!: MailRows;
  metered = false;
  /** Breaks the app around a transaction: it did not happen, or it did and nobody heard. */
  kill: () => "before" | "after" | undefined = () => undefined;
  isDead = false;
  writes = 0;
  /** Timers that are set and did not go off. They never do by themselves. */
  alarms: { readonly at: number; readonly work: () => void }[] = [];
  private readonly folder = mkdtempSync(join(tmpdir(), "muu-sync-"));
  private connection!: Connection;

  constructor(
    readonly server: MailServer,
    private readonly options: Partial<SyncOptions> = {},
  ) {
    server.now = () => this.now;
    benches.push(this);
  }

  async open(): Promise<this> {
    const inner = (this.connection = await openDatabase(nodeDriver(), { folder: this.folder, key: "ab".repeat(32), kind: "mail" }));
    await prepareMail(inner);
    const guarded: Connection = {
      ...inner,
      batch: async (commands) => {
        const kill = this.kill();
        if (kill === "before") this.isDead = true;
        if (this.isDead) throw new StoreError("closed");
        await inner.batch(commands);
        this.writes += 1;
        if (kill === undefined) return;
        this.isDead = true;
        throw new StoreError("closed");
      },
    };
    this.rows = new MailRows(guarded);
    this.start();
    return this;
  }

  private start(): void {
    const { rows } = this;
    this.sync = new MailSync({
      accountId: "a1",
      server: this.server,
      copy: () => Promise.resolve(rows),
      isMetered: () => this.metered,
      now: () => this.now,
      timer: (work, ms) => this.alarms.push({ at: this.now + ms, work }),
      ...this.options,
    });
    this.sync.setFront(true);
  }

  /** The app is closed, and opened again over what is on the disk. */
  async restart(): Promise<void> {
    this.sync.close();
    this.alarms = [];
    await this.connection.close();
    this.isDead = false;
    await this.open();
  }

  async end(): Promise<void> {
    this.sync.close();
    await settled();
    await this.connection.close();
    rmSync(this.folder, { recursive: true, force: true });
  }

  /** Asks until there is nothing else to do. */
  async quiet(): Promise<void> {
    for (let turns = 0; ; turns += 1) {
      if (turns > 40) throw new Error(`It does not end: ${JSON.stringify(this.sync.status)}`);
      const heard = await this.sync.hear();
      await settled(() => !isRunning(this.sync));
      if (this.isDead) await this.restart();
      else if (heard && this.sync.status.phase === "equal") return;
      // What rested was a pause, and time goes by.
      this.now += 25 * 3_600_000;
      for (const { work } of this.alarms.splice(0)) work();
    }
  }

  /** Where the phone is not as the server. */
  async differences(): Promise<readonly string[]> {
    const { server, rows, now } = this;
    const inbox = server.data.folders.find(({ role }) => role === "inbox")?.id ?? "";
    const floor = now / 1000 - WINDOW_DAYS * 86_400;
    const live = server.live();
    const coveredIn = (id: string): number | null | undefined => this.sync.covered({ kind: "folder", mailboxId: id });
    // Of an old server, only what is said to be here has to be.
    const inWindow = new Set(live.filter(({ folder, second }) => folder === inbox || (second >= floor && (server.kind === "muu" || coveredIn(folder) !== undefined))).map(({ thread }) => thread));
    const threads = (await this.connection.all("SELECT DISTINCT thread FROM message")).map(({ thread }) => String(thread));
    const wrong: string[] = [];
    const order = (some: readonly { readonly id: string }[]): string => JSON.stringify([...some].sort((a, b) => (a.id < b.id ? -1 : 1)));
    for (const thread of new Set([...threads, ...inWindow])) {
      const [there, here] = [live.filter((message) => message.thread === thread).map((message) => pickAs(emailOf(message))), await rows.conversation(thread)];
      if (order(there) !== order(here.map(pickAs))) wrong.push(`${thread}: ${brief(there)} and on the phone ${brief(here)}`);
    }
    for (const { id, name } of server.data.folders) {
      const walk: Walk = { kind: "folder", mailboxId: id };
      const from = coveredIn(id);
      if (from === undefined && (server.kind === "muu" || id === inbox)) wrong.push(`${name} is not covered`);
      if (from === undefined) continue;
      const latest = new Map<string, Message>();
      for (const message of live.filter(({ folder }) => folder === id).sort((a, b) => a.second - b.second)) latest.set(message.thread, message);
      const there = [...latest.values()].filter(({ second }) => second >= (from ?? -Infinity)).map(({ thread }) => thread);
      const here = (await rows.page(walk, undefined, 100_000)).filter(({ latest: email }) => Date.parse(email.receivedAt ?? "") / 1000 >= (from ?? -Infinity));
      if (JSON.stringify([...there].sort()) !== JSON.stringify(here.map((one) => one.latest.threadId).sort())) wrong.push(`the list of ${name}: ${there.length} and ${here.length}`);
    }
    if (order(await rows.mailboxes()) !== order(server.mailboxes())) wrong.push("the folders");
    return wrong;
  }
}

const brief = (some: readonly Email[]): string =>
  some.map(({ id, blobId, threadId, mailboxIds, keywords, receivedAt }) => [id, blobId, threadId, ...Object.keys(mailboxIds ?? {}), ...Object.keys(keywords ?? {}), receivedAt].join(" ")).join(", ") || "nothing";
const pickAs = (email: Email): Email => {
  const { id, blobId, threadId, mailboxIds, receivedAt, from, to, subject, preview, hasAttachment, size } = email;
  const keywords = Object.fromEntries(Object.entries(email.keywords ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { id, blobId, threadId, mailboxIds, keywords, receivedAt, from, to, subject, preview, hasAttachment, size } as Email;
};

const isRunning = (sync: MailSync): boolean => (sync as unknown as { running: boolean }).running;

async function settled(isDone: () => boolean = () => true): Promise<void> {
  do await new Promise((resolve) => setImmediate(resolve));
  while (!isDone());
}

/** An account with its folders, `count` messages a minute apart, and the same in Archive. */
function filled(count: number, server = new MailServer()): MailServer & { inbox: string; archive: string } {
  const inbox = server.folder("Inbox", "inbox");
  const archive = server.folder("Archive", "archive");
  server.now = () => START;
  for (let n = 0; n < count; n += 1) {
    server.add(inbox, START / 1000 - n * 60);
    server.add(archive, START / 1000 - n * 60);
  }
  return Object.assign(server, { inbox, archive });
}

async function phoneOf(server: MailServer, options?: Partial<SyncOptions>): Promise<PhoneBench> {
  const bench = await new PhoneBench(server, options).open();
  await bench.quiet();
  return bench;
}

describe("a round", () => {
  it("brings new mail, changes and deletions in one request, and asks for nothing twice", async () => {
    const server = filled(5);
    const bench = await phoneOf(server);
    expect(await bench.differences()).toEqual([]);
    server.requests = [];
    server.change((touch) => {
      const [first, second, third] = server.live() as Message[];
      first!.keywords.$seen = true;
      second!.isDead = true;
      third!.folder = server.archive;
      for (const one of [first, second, third]) touch(one!);
      server.add(server.inbox, START / 1000);
    });
    expect(await bench.sync.hear()).toBe(true);
    expect(server.requests).toHaveLength(1);
    expect(await bench.differences()).toEqual([]);
  });

  it("brings the rest of a conversation, wherever it is, and nothing of what is not wanted", async () => {
    const server = filled(1);
    const old = START / 1000 - 200 * 86_400;
    const mate = server.add(server.archive, old, { thread: "long" });
    const alone = server.add(server.archive, old);
    const bench = await phoneOf(server);
    expect(await bench.rows.known([mate.id, alone.id])).toEqual(new Map());
    server.change(() => server.add(server.inbox, START / 1000, { thread: "long" }));
    await bench.sync.hear();
    expect((await bench.rows.conversation("long")).map(({ id }) => id)).toContain(mate.id);
    server.change((touch) => {
      alone.keywords.$seen = true;
      touch(alone);
    });
    await bench.sync.hear();
    expect((await bench.rows.known([alone.id])).size).toBe(0);
    server.change((touch) => {
      alone.folder = server.inbox;
      touch(alone);
    });
    await bench.sync.hear();
    expect((await bench.rows.known([alone.id])).size).toBe(1);
  });

  it("takes nothing of an answer about another account", async () => {
    const server = filled(3);
    server.spoil = (name, args) => [name, name === "Email/changes" ? { ...args, accountId: "a2" } : args];
    const bench = await new PhoneBench(server).open();
    expect(await bench.sync.hear()).toBe(false);
    expect(bench.sync.status.trouble).toBe("answers");
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.inbox })).toBeUndefined();
  });

  it("says so when an answer leaves out a message, and writes none of it", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    const { writes } = bench;
    server.change(() => server.add(server.inbox, START / 1000));
    server.spoil = (name, args) => [name, name === "Email/get" ? { ...args, list: [] } : args];
    expect(await bench.sync.hear()).toBe(false);
    expect(bench.writes).toBe(writes);
    server.spoil = (name, args) => [name, args];
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });
});

describe("when", () => {
  it("does nothing behind: no request, no timer, and what was on its way is not written", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    const { writes } = bench;
    server.requests = [];
    server.between = () => { bench.sync.setFront(false); };
    server.change(() => server.add(server.inbox, START / 1000));
    expect(await bench.sync.hear()).toBe(false);
    await settled();
    expect(await bench.sync.hear()).toBe(false);
    expect(server.requests).toHaveLength(1);
    expect(bench.writes).toBe(writes);
    expect(bench.alarms).toEqual([]);
    server.between = () => undefined;
    bench.sync.setFront(true);
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("with nothing to do, it asks nothing and sets no timer", async () => {
    const bench = await phoneOf(filled(3));
    expect(bench.alarms).toEqual([]);
  });

  it("asks a server that does not answer less and less", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.requests = [];
    server.fault = () => "before";
    void bench.sync.hear();
    const pauses: number[] = [];
    for (let n = 0; n < 8; n += 1) {
      await settled(() => bench.alarms.length > 0);
      const [alarm] = bench.alarms.splice(0);
      pauses.push(alarm!.at - bench.now);
      bench.now = alarm!.at;
      alarm!.work();
    }
    await settled();
    expect(server.requests.length).toBeLessThanOrEqual(9);
    expect(pauses.at(-1)).toBeGreaterThanOrEqual(60_000);
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.inbox })).toBeNull();
  });

  it.each([
    ["the page of a Wi-Fi", () => new SyntaxError("Unexpected token <"), "network"],
    ["a request that the system cuts", () => new ApiError("aborted", "cut"), "network"],
    ["anything else", () => new TypeError("x is undefined"), "answers"],
  ] as const)("%s in place of an answer is not asked again at once", async (_name, error, trouble) => {
    const server = filled(3);
    const bench = await phoneOf(server);
    let asked = 0;
    const call = server.call.bind(server);
    server.call = () => {
      asked += 1;
      return Promise.reject(error());
    };
    expect(await bench.sync.hear()).toBe(false);
    expect([asked, bench.sync.status.trouble, bench.alarms.length]).toEqual([1, trouble, 1]);
    server.call = call;
    await bench.quiet();
    expect(bench.sync.status.trouble).toBeUndefined();
  });

  it("a server with another epoch each time is not asked for ever", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.requests = [];
    const call = server.call.bind(server);
    server.call = (calls, signal) => {
      server.renew();
      return call(calls, signal);
    };
    expect(await bench.sync.hear()).toBe(false);
    expect(server.requests.length).toBeLessThan(6);
    server.call = call;
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("a session that ended is not asked again by itself", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.call = () => Promise.reject(new ApiError("invalid-credentials", "ended", { status: 401 }));
    await bench.sync.hear();
    expect(bench.sync.status.trouble).toBe("session");
    expect(bench.alarms.every(({ at }) => at - bench.now >= 3_600_000)).toBe(true);
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.inbox })).toBeUndefined();
  });

  it("leaves the rest for a connection without a limit, and still hears", async () => {
    const server = filled(2700);
    const bench = await new PhoneBench(server).open();
    bench.metered = true;
    await bench.sync.hear();
    await settled(() => bench.sync.status.waitsForWifi || bench.sync.status.trouble !== undefined);
    expect(bench.sync.status).toMatchObject({ waitsForWifi: true, trouble: undefined });
    const known = (await bench.rows.countIn(server.inbox)) + (await bench.rows.countIn(server.archive));
    expect(known).toBeGreaterThanOrEqual(5000);
    expect(known).toBeLessThan(5300);
    server.change(() => server.add(server.inbox, START / 1000 + 5));
    expect(await bench.sync.hear()).toBe(true);
    bench.sync.downloadNow();
    await settled(() => bench.sync.status.phase === "equal");
    expect(await bench.differences()).toEqual([]);
  }, 60_000);
});

describe("a gap", () => {
  it("looks at everything, keeps the list on the screen, and downloads no header that is here", async () => {
    const server = filled(400);
    const bench = await phoneOf(server);
    const [gone, moved] = server.live() as Message[];
    gone!.isDead = true;
    moved!.folder = server.archive;
    server.add(server.inbox, START / 1000 + 1);
    let headers = 0;
    let isFirst = true;
    server.spoil = (name, args) => {
      if (name === "Email/changes" && isFirst) {
        isFirst = false;
        return ["error", { type: "cannotCalculateChanges" }];
      }
      if (name === "Email/get") headers += (args.list as object[]).filter((one) => "subject" in one).length;
      return [name, args];
    };
    const sizes: number[] = [];
    server.between = () => { void bench.rows.countIn(server.inbox).then((n) => sizes.push(n)); };
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
    expect(headers).toBe(1);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(399);
  });

  it("a server that always answers with one does not make it look for ever", async () => {
    const server = filled(1000);
    const bench = await phoneOf(server);
    server.spoil = (name, args) => (name === "Email/changes" ? ["error", { type: "cannotCalculateChanges" }] : [name, args]);
    server.bytes = 0;
    for (let hour = 0; hour < 24; hour += 1) {
      await bench.sync.hear();
      await settled();
      bench.now += 3_600_000;
      for (const { work } of bench.alarms.splice(0)) work();
      await settled();
    }
    expect(server.requests.filter((names) => names.includes("Email/query")).length).toBeLessThan(120);
    expect(bench.sync.status.trouble).toBe("resting");
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.inbox })).toBeUndefined();
    server.spoil = (name, args) => [name, args];
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("a server that says that there is more, from the same place, is not asked for ever", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.requests = [];
    server.spoil = (name, args) => [name, name === "Email/changes" ? { ...args, hasMoreChanges: true, newState: args.oldState } : args];
    expect(await bench.sync.hear()).toBe(false);
    expect(server.requests).toHaveLength(1);
  });
});

describe("another epoch", () => {
  it("a store filled again: every id is another one, no header is downloaded, and nothing is twice", async () => {
    const server = filled(300);
    const bench = await phoneOf(server);
    server.refill();
    let headers = 0;
    server.spoil = (name, args) => {
      if (name === "Email/get") headers += (args.list as object[]).filter((one) => "subject" in one).length;
      return [name, args];
    };
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
    expect(headers).toBe(0);
  });

  it("the list stays under the new ids of its folders while it looks", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.refill();
    server.between = (name) => {
      if (name === "Email/query") bench.sync.setFront(false);
    };
    await bench.sync.hear();
    await settled(() => !isRunning(bench.sync));
    expect(bench.sync.status.phase).toBe("checking");
    for (const { id } of server.data.folders) expect(await bench.rows.page({ kind: "folder", mailboxId: id }, undefined, 9)).toHaveLength(3);
  });

  it("the same bytes with another date are another message, and the one there was stays", async () => {
    const server = filled(2);
    const [newest] = server.live();
    // The walk of Archive ends before it: it is here because of its conversation, that was seen already.
    server.limits.query = 2;
    for (const days of [150, 151, 152]) server.add(server.archive, START / 1000 - days * 86_400);
    const old = server.add(server.archive, START / 1000 - 200 * 86_400, { thread: newest!.thread, blob: "same" });
    const bench = await phoneOf(server);
    server.renew();
    server.add(server.archive, START / 1000, { blob: "same" });
    await bench.quiet();
    expect((await bench.rows.known([old.id])).size).toBe(1);
    expect(await bench.differences()).toEqual([]);
  });

  it("nothing is written of an answer that is already of the other one", async () => {
    const server = filled(400);
    const bench = await new PhoneBench(server).open();
    const written: number[] = [];
    server.fault = () => {
      const pages = server.requests.filter((names) => names.includes("Email/query")).length;
      if (pages === 2 && written.length === 0) server.refill();
      if (pages >= 2) written.push(bench.writes);
      return undefined;
    };
    await settled(() => written.length >= 3);
    // The page of the walk, the session, and the first question to the new store.
    expect(written[1]).toBe(written[0]);
    expect(written[2]).toBe(written[0]);
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("is asked for before anything else when the app starts", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    bench.sync.close();
    const calls: string[] = [];
    const [session, call] = [server.session.bind(server), server.call.bind(server)];
    server.session = () => {
      calls.push("session");
      return session();
    };
    server.call = (some, signal) => {
      calls.push("call");
      return call(some, signal);
    };
    await bench.restart();
    await bench.quiet();
    expect(calls.slice(0, 2)).toEqual(["session", "call"]);
  });

  it("an id that comes with other bytes is another store that said nothing", async () => {
    const server = filled(3, new MailServer("old"));
    const bench = await phoneOf(server);
    const backup = server.copy();
    server.change(() => server.add(server.inbox, START / 1000 + 5, { blob: "before" }));
    await bench.quiet();
    server.restore(backup);
    bench.now += 300_000;
    server.change(() => server.add(server.inbox, START / 1000 + 5, { blob: "after" }));
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });
});

describe("a walk", () => {
  // One is fewer than what a page has again of the last one, and fifteen are more.
  it.each([["muu", 1], ["old", 1], ["muu", 15], ["old", 15]] as const)("three pages of messages in one second, with some arriving and leaving at each step (%s, %d)", async (kind, count) => {
    const server = new MailServer(kind);
    server.limits.query = 40;
    server.now = () => START;
    const inbox = server.folder("Inbox", "inbox");
    for (let n = 0; n < 130; n += 1) server.add(inbox, START / 1000 - 500);
    for (let n = 0; n < 30; n += 1) server.add(inbox, START / 1000 - 1000 - n);
    const bench = new PhoneBench(server);
    let turns = 0;
    server.between = (name) => {
      if (name !== "Email/query" || (turns += 1) * count > 60) return;
      bench.now += 1000;
      server.change((touch) => {
        const all = server.live().filter(({ second }) => second === START / 1000 - 500);
        for (const leaving of all.slice(-3 - count, -3)) {
          leaving.isDead = true;
          touch(leaving);
          server.add(inbox, START / 1000);
        }
      });
    };
    await bench.open();
    await bench.quiet();
    // It saw by itself that the positions moved. The count of the Inbox, that would find it later, is another net.
    expect(server.requests.filter((names) => names.join() === "Email/get,Mailbox/get")).toHaveLength(1);
    // An old server hears from two minutes back.
    bench.now += 200_000;
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("goes on from where it was, also when the clock had been a year ahead", async () => {
    const server = filled(400);
    const bench = await phoneOf(server);
    bench.now += 365 * DAY;
    await bench.quiet();
    expect((await bench.rows.known(server.live().map(({ id }) => id))).size).toBe(400);
    expect(await bench.differences()).toEqual([]);
    bench.now = START;
    await bench.quiet();
    expect((await bench.rows.known(server.live().map(({ id }) => id))).size).toBe(800);
    expect(await bench.differences()).toEqual([]);
  });

  it("a message of a date that is still said to be here comes in, although it is older than the window by now", async () => {
    const server = filled(3);
    const oldest = START / 1000 - WINDOW_DAYS * 86_400;
    server.add(server.archive, oldest - 86_400);
    const bench = await phoneOf(server);
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.archive })).toBe(oldest);
    bench.now += DAY / 2;
    const { id } = server.add(server.archive, oldest + 3600);
    server.change((touch) => { touch(server.data.messages.get(id)!); });
    await bench.sync.hear();
    expect((await bench.rows.known([id])).size).toBe(1);
    // And when it is said no more, it goes.
    bench.now += DAY;
    await bench.quiet();
    expect((await bench.rows.known([id])).size).toBe(0);
    expect(await bench.differences()).toEqual([]);
  });

  it("where a folder is said to be here to its end, an old message comes in too", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.archive })).toBeNull();
    server.change(() => server.add(server.archive, START / 1000 - 300 * 86_400));
    await bench.sync.hear();
    expect(await bench.differences()).toEqual([]);
  });

  it("finds that the Inbox has fewer than the server says, and looks once", async () => {
    const server = filled(20);
    const bench = await phoneOf(server);
    // Behind its back: what a defect that nobody knows of would do.
    const [lost] = server.live() as Message[];
    await bench.rows.write({ gone: [lost!.id] });
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
    server.spoil = (name, args) => [name, name === "Mailbox/get" ? { ...args, list: (args.list as object[]).map((one) => ({ ...one, totalEmails: 999 })) } : args];
    server.requests = [];
    for (let n = 0; n < 5; n += 1) await bench.sync.hear();
    expect(server.requests).toHaveLength(5);
  });
});

it("an old server is asked from some minutes back: a transaction that ended late is heard of, without waiting for the weekly look", async () => {
  const server = filled(3, new MailServer("old"));
  const bench = await phoneOf(server);
  bench.now += 300_000;
  server.change(() => server.add(server.inbox, START / 1000 + 300));
  await bench.sync.hear();
  bench.now += 10_000;
  server.lag = () => 60_000;
  server.change(() => server.add(server.inbox, START / 1000 + 301));
  await bench.sync.hear();
  expect(await bench.differences()).toEqual([]);
});

it("says that an older Muu should be updated, and of another server nothing", async () => {
  const bench = await phoneOf(filled(1, new MailServer("old")));
  expect(bench.sync.status.oldServer).toBe(true);
  expect((await phoneOf(filled(1))).sync.status.oldServer).toBe(false);
});

/**
 * Random stories. Whatever changes, wherever a request is lost and wherever the app is
 * killed, when all of that stops the phone has what the server has.
 */
describe("the copy and a server, after anything", () => {
  /** Some transactions, with one or many messages in each. */
  function live(server: MailServer, random: (below: number) => number, now: number): void {
    const { folders } = server.data;
    const folder = (): string => folders[random(folders.length)]?.id ?? "";
    const all = server.live();
    const some = (count: number): readonly Message[] => Array.from({ length: Math.min(count, all.length) }, () => all[random(all.length)]!);
    // Often in the same second, and often older than what is kept.
    const second = (): number => Math.floor(now / 1000) - [random(3), random(5) * 86_400, random(200) * 86_400, 95 * 86_400][random(4)]!;
    switch (random(10)) {
      case 0:
      case 1:
      case 2:
        server.change(() => {
          for (let n = 0; n <= random(4) * random(4); n += 1) {
            const [mate] = random(2) === 0 ? some(1) : [];
            server.add(folder(), second(), { ...(mate === undefined ? {} : { thread: mate.thread }), written: second() });
          }
        });
        return;
      case 3:
      case 4:
        server.change((touch) => {
          for (const message of some(1 + random(20))) {
            const keyword = ["$seen", "$flagged", "work"][random(3)]!;
            if (keyword in message.keywords) message.keywords = Object.fromEntries(Object.keys(message.keywords).filter((key) => key !== keyword).map((key) => [key, true]));
            else message.keywords = { ...message.keywords, [keyword]: true };
            touch(message);
          }
        });
        return;
      case 5:
      case 6:
        server.change((touch) => {
          const to = folder();
          for (const message of some(1 + random(12))) {
            message.folder = to;
            touch(message);
          }
        });
        return;
      case 7:
        server.change((touch) => {
          for (const message of some(1 + random(6))) {
            message.isDead = true;
            touch(message);
          }
        });
        return;
      case 8:
        // Two conversations that turn out to be one.
        server.change((touch) => {
          const [a, b] = some(2);
          if (a === undefined || b === undefined) return;
          for (const message of all.filter(({ thread }) => thread === b.thread)) {
            message.thread = a.thread;
            touch(message);
          }
        });
        return;
      default:
        if (random(3) > 0) server.folder(`Folder ${random(1000)}`);
        else if (folders.length > 2) server.deleteFolder(folders[1 + random(folders.length - 1)]!.id);
    }
  }

  async function story(seed: number, kind: "muu" | "old"): Promise<readonly string[]> {
    const random = randomOf(seed);
    const server = new MailServer(kind);
    server.limits = { query: [3, 8, 200][random(3)]!, get: [8, 30, 500][random(3)]!, changes: [2, 7, 500][random(3)]! };
    server.now = () => START;
    server.folder("Inbox", "inbox");
    server.folder("Archive", "archive");
    server.folder("Trash", "trash");
    for (let n = 0; n < random(30); n += 1) live(server, random, START);
    const bench = new PhoneBench(server, { small: random(2) === 0 });
    if (kind === "old") server.lag = () => [0, 0, random(100_000)][random(3)]!;
    const backups = [server.copy()];
    // It arrives without its last answers, and nobody chooses where.
    const noise = (): void => {
      server.between = () => {
        if (random(6) === 0) live(server, random, bench.now);
        if (random(80) === 0) bench.sync.setFront(false);
      };
      server.fault = () => [undefined, undefined, undefined, undefined, undefined, "before", "after"][random(7)] as "before" | "after" | undefined;
      bench.kill = () => [...Array<undefined>(12), "before", "after"][random(14)] as "before" | "after" | undefined;
    };
    const quiet = (): void => {
      server.between = () => undefined;
      server.fault = () => undefined;
      bench.kill = () => undefined;
    };
    await bench.open();
    for (let phase = 0; phase < 4; phase += 1) {
      noise();
      for (let n = 0; n < 6 + random(10); n += 1) {
        for (let m = 0; m < random(5); m += 1) live(server, random, bench.now);
        if (random(25) === 0) backups.push(server.copy());
        if (random(25) === 0) server.restore(backups[random(backups.length)]!);
        if (kind === "muu" && random(40) === 0) server.refill();
        void bench.sync.hear();
        for (let turns = random(60); turns > 0; turns -= 1) await settled();
        if (bench.isDead || random(8) === 0) await bench.restart();
        bench.sync.setFront(true);
        bench.now += [1000, 60_000, 3_600_000, DAY][random(4)]!;
        for (const { work } of bench.alarms.splice(0)) work();
      }
      quiet();
      bench.sync.setFront(true);
      await bench.quiet();
      if (kind === "old") {
        // A round, and the weekly look.
        bench.now += 8 * DAY;
        await bench.quiet();
      }
      const wrong = await bench.differences();
      if (wrong.length > 0) return [`seed ${seed}, phase ${phase}`, ...wrong];
    }
    return [];
  }

  it.each(["muu", "old"] as const)("%s", async (kind) => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
      expect(await story(seed, kind)).toEqual([]);
      for (const bench of benches.splice(0)) await bench.end();
    }
  }, 3_600_000);
});
