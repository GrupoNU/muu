import { ApiError } from "@muu/core/api/errors";
import type { Email } from "@muu/core/mail/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { emailOf, MailServer, placesOf, randomOf, type Message } from "../test/mailServer";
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
  for (const bench of benches.splice(0)) {
    await bench.end();
    expect(bench.server.requests.length).toBeLessThan(bench.server.most);
  }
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
    server.before = () => this.claims();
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

  /**
   * What the phone says that is here, at any moment: between two pages, in the middle of a look
   * at everything, with a round to hear. Of the messages that did not change since the state it
   * follows from, those of that date on are there, and none that is not.
   */
  async claims(): Promise<void> {
    const { server, sync } = this;
    const state = (sync as unknown as { state?: { cursors: readonly { state: string }[] } }).state?.cursors.at(-1)?.state ?? "";
    const [epoch, seq = "0", n = "Infinity"] = state.split("-");
    if (server.kind !== "muu" || epoch !== server.epoch) return;
    for (const { id, name } of server.data.folders) {
      const from = sync.covered({ kind: "folder", mailboxId: id });
      if (from === undefined) continue;
      const rows = await this.connection.all("SELECT m.id FROM message m JOIN place p ON p.pk = m.pk JOIN mailbox b ON b.n = p.mailbox WHERE b.id = ?", [id]);
      const here = new Set(rows.map((row) => String(row.id)));
      for (const one of here) if (!server.data.messages.has(one)) this.lies.push(`${name} from ${from}: with ${one}, that is of nobody`);
      for (const message of server.data.messages.values()) {
        if (message.changed > Number(seq) || (message.changed === Number(seq) && message.n > Number(n))) continue;
        const isThere = !message.isDead && placesOf(message).includes(id);
        if (isThere && message.second >= (from ?? -Infinity) && !here.has(message.id)) this.lies.push(`${name} from ${from}: without ${message.id}`);
        if (!isThere && here.has(message.id)) this.lies.push(`${name} from ${from}: with ${message.id}`);
      }
    }
  }
  readonly lies: string[] = [];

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
    // What has to be here is decided here, and not by what the phone says of itself. Under an old
    // server that sorts by another date, a walk cannot know where the window ends: only the Inbox, to its end.
    const isLost = server.kind === "old" && live.some(({ second, written }) => second !== written);
    const inWindow = new Set(live.filter((message) => placesOf(message).includes(inbox) || (message.second >= floor && !isLost)).map(({ thread }) => thread));
    const threads = (await this.connection.all("SELECT DISTINCT thread FROM message")).map(({ thread }) => String(thread));
    const wrong: string[] = [];
    const order = (some: readonly { readonly id: string }[]): string => JSON.stringify([...some].sort((a, b) => (a.id < b.id ? -1 : 1)));
    for (const thread of new Set([...threads, ...inWindow])) {
      const [there, here] = [live.filter((message) => message.thread === thread).map((message) => pickAs(emailOf(message))), await rows.conversation(thread)];
      if (order(there) !== order(here.map(pickAs))) wrong.push(`${thread}: ${brief(there)} and on the phone ${brief(here)}`);
    }
    for (const { id, name } of server.data.folders) {
      const walk: Walk = { kind: "folder", mailboxId: id };
      const from = this.sync.covered(walk);
      // The floor goes up with the clock, and what is said goes after it once a day.
      if (id === inbox ? from !== null : server.kind === "muu" && (from === undefined || (from !== null && from > floor + 86_400))) wrong.push(`${name} is said to be here from ${from}`);
      if (from === undefined) continue;
      const latest = new Map<string, Message>();
      for (const message of live.filter((message) => placesOf(message).includes(id)).sort((a, b) => a.second - b.second)) latest.set(message.thread, message);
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
  const { id, blobId, threadId, receivedAt, from, to, subject, preview, hasAttachment, size } = email;
  const mailboxIds = Object.fromEntries(Object.entries(email.mailboxIds ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  const keywords = Object.fromEntries(Object.entries(email.keywords ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { id, blobId, threadId, mailboxIds, keywords, receivedAt, from, to, subject, preview, hasAttachment, size } as Email;
};

const isRunning = (sync: MailSync): boolean => (sync as unknown as { running: boolean }).running;

async function settled(isDone: () => boolean = () => true): Promise<void> {
  // Without an end, one that fails would go on behind the others, and Jest would not finish.
  const until = Date.now() + 60_000;
  do {
    await new Promise((resolve) => setImmediate(resolve));
    if (Date.now() > until) throw new Error("It did not come to that");
  } while (!isDone());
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
    // Old, and in no window: it is wanted because its conversation is here.
    const late = server.add(server.archive, old, { thread: "long" });
    server.change((touch) => { touch(late); });
    await bench.sync.hear();
    expect((await bench.rows.known([late.id])).size).toBe(1);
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
    // Nor adds anything, while it does not know what changed.
    await settled(() => !isRunning(bench.sync));
    expect(server.requests.flat()).not.toContain("Email/query");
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
  it("counts what it asks for with data that costs, also what no walk sees, and does not begin the count again with each look", async () => {
    const server = filled(1);
    const [newest] = server.live();
    for (let n = 0; n < 30; n += 1) server.add(server.archive, START / 1000 - (200 + n) * 86_400, { thread: newest!.thread });
    // Under the floor and out of the page that ends there, so that only a question by its id finds them.
    server.limits.query = 2;
    const bench = await phoneOf(server);
    bench.metered = true;
    const spent = (): number => (bench.sync as unknown as { state: { metered: number } }).state.metered;
    const look = async (): Promise<void> => {
      let isFirst = true;
      server.spoil = (name, args) => {
        if (name !== "Email/changes" || !isFirst) return [name, args];
        isFirst = false;
        return ["error", { type: "cannotCalculateChanges" }];
      };
      await bench.sync.hear();
      await settled(() => bench.sync.status.phase === "equal");
    };
    await look();
    const first = spent();
    expect(first).toBeGreaterThanOrEqual(30);
    bench.now += 3_700_000;
    await look();
    expect(spent()).toBeGreaterThanOrEqual(2 * first - 1);
  });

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

  it("does not say that a folder is here until every row of it was seen again, or asked for", async () => {
    const server = filled(60);
    const bench = await phoneOf(server);
    server.change((touch) => {
      const [gone] = server.live();
      gone!.isDead = true;
      touch(gone!);
    });
    let isFirst = true;
    server.spoil = (name, args) => {
      if (name !== "Email/changes" || !isFirst) return [name, args];
      isFirst = false;
      return ["error", { type: "cannotCalculateChanges" }];
    };
    await bench.quiet();
    expect(bench.lies).toEqual([]);
    expect(await bench.differences()).toEqual([]);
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
    // Nobody saw them yet under this one, so it does not say that they are here.
    expect(server.data.folders.map(({ id }) => bench.sync.covered({ kind: "folder", mailboxId: id }))).toEqual([undefined, undefined, undefined].slice(0, server.data.folders.length));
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

  // What one row needs to give its place to another with the same bytes. In each, breaking the rule
  // loses a message that the server has, and that nothing else would bring back.
  it("a copy in another folder is another message", async () => {
    const server = filled(2);
    const second = START / 1000 - 200 * 86_400;
    // In another page than its conversation, that would name it.
    server.limits.query = 2;
    for (const days of [150, 151, 152]) for (const folder of [server.inbox, server.archive]) server.add(folder, START / 1000 - days * 86_400);
    const old = server.add(server.archive, second, { thread: server.live()[0]!.thread, blob: "same" });
    const bench = await phoneOf(server);
    server.renew();
    server.add(server.inbox, second, { blob: "same" });
    await bench.quiet();
    expect((await bench.rows.known([old.id])).size).toBe(1);
    expect(await bench.differences()).toEqual([]);
  });

  it("two copies in one folder are two, together in a page or one after the other", async () => {
    for (const between of [0, 5]) {
      const server = filled(2);
      server.limits.query = between === 0 ? 200 : 2;
      const second = START / 1000 - 200 * 86_400;
      const hidden = server.add(server.archive, second, { blob: "same" });
      for (let n = 0; n < between; n += 1) server.add(server.inbox, second);
      server.add(server.inbox, second, { blob: "same" });
      const bench = await phoneOf(server);
      expect((await bench.rows.known([hidden.id])).size).toBe(0);
      server.renew();
      hidden.folder = server.inbox;
      await bench.quiet();
      expect(await bench.differences()).toEqual([]);
    }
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
    bench.now += 1000;
    server.change((touch) => {
      server.add(server.inbox, START / 1000 + 5, { blob: "before" });
      const [marked] = server.live() as Message[];
      marked!.keywords = { $seen: true };
      touch(marked!);
    });
    await bench.sync.hear();
    server.restore(backup);
    bench.now += 300_000;
    server.change(() => server.add(server.inbox, START / 1000 + 5, { blob: "after" }));
    // Nobody tells that the first one is not read any more: only looking at everything finds it.
    await bench.sync.hear();
    await settled(() => bench.sync.status.phase === "equal");
    expect(await bench.differences()).toEqual([]);
  });
});

describe("a server that does not keep its word", () => {
  /** Two stores behind one name: which one answers a session, a page of a walk, and the rest. */
  it.each([
    ["one and the other", undefined],
    ["the sessions from the first", { session: 0 }],
    ["the pages from the second", { session: 0, rest: 0, page: 1 }],
  ] as const)("two stores: %s", async (_name, split) => {
    const server = filled(120);
    const other = new MailServer();
    other.data = server.copy();
    other.epoch = "other";
    for (const message of other.live().slice(0, 15)) message.isDead = true;
    for (let n = 0; n < 15; n += 1) other.add(server.archive, START / 1000 - n, { blob: `only ${n}` }).keywords = {};
    server.limits.query = 40;
    let turn = 0;
    const [call, session] = [server.call.bind(server), server.session.bind(server)];
    const pick = (what: "session" | "page" | "rest"): boolean => ((split as Record<string, number> | undefined)?.[what] ?? (turn += 1) % 2) === 1;
    server.call = (calls, signal) => (pick(calls.some(([name]) => name === "Email/query") ? "page" : "rest") ? other.call(calls, signal) : call(calls, signal));
    server.session = () => (pick("session") ? other.session() : session());
    const bench = await new PhoneBench(server).open();
    for (let n = 0; n < 5; n += 1) {
      await bench.sync.hear();
      await settled(() => !isRunning(bench.sync));
      // Whatever it took from the second one was thrown away: it is the first, or it does not say that it is.
      if (bench.sync.status.phase === "equal") expect(await bench.differences()).toEqual([]);
      bench.now += 3_700_000;
    }
    Object.assign(server, { call, session });
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it.each([
    ["and brings nothing", false, 10],
    ["and brings always the same", true, 260],
  ])("there is always more, each time from another state, %s", async (_name, isSome, most) => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.requests = [];
    let n = 0;
    server.spoil = (name, args) =>
      name === "Email/changes" ? [name, { ...args, hasMoreChanges: true, newState: `e1-1-${(n += 1)}-1`, updated: isSome ? [server.live()[0]!.id] : [] }] : [name, args];
    expect(await bench.sync.hear()).toBe(false);
    expect(server.requests.length).toBeLessThan(most);
    expect([bench.sync.status.trouble, bench.alarms.length]).toEqual(["answers", 1]);
    server.spoil = (name, args) => [name, args];
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("a page of Archive that comes short, once, is found by the count", async () => {
    const server = filled(60);
    server.limits.query = 13;
    let pages = 0;
    server.spoil = (name, args) => {
      if (name !== "Email/query" || (args.ids as string[]).some((id) => server.data.messages.get(id)?.folder !== server.archive) || (pages += 1) !== 3) return [name, args];
      return [name, { ...args, ids: (args.ids as string[]).slice(0, -2) }];
    };
    const bench = await phoneOf(server);
    for (let n = 0; n < 3; n += 1) await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("one that says that there is nothing else is looked at once a month, and not with data that costs", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    // A defect that no count finds: a mark that nobody told of.
    server.live()[0]!.keywords.$seen = true;
    bench.metered = true;
    bench.now += 31 * DAY;
    await bench.quiet();
    expect(await bench.differences()).toHaveLength(1);
    bench.metered = false;
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("asking for one at a time is not obeyed", async () => {
    const server = filled(150);
    const session = server.session.bind(server);
    server.session = async () => {
      const said = await session();
      return { ...said, capabilities: { ...said.capabilities, "urn:ietf:params:jmap:core": { maxObjectsInGet: 1 } } };
    };
    await phoneOf(server);
    expect(server.requests.length).toBeLessThan(20);
  });

  it.each(["Email/query", "Email/changes"])("more than was asked for, in %s, is not read", async (method) => {
    const server = filled(3);
    const extra = Array.from({ length: 300 }, (_none, n) => `x${n}`);
    const bench = await new PhoneBench(server).open();
    server.spoil = (name, args) => (name === method ? [name, { ...args, [name === "Email/query" ? "ids" : "updated"]: extra }] : [name, args]);
    await bench.sync.hear();
    await settled(() => !isRunning(bench.sync));
    expect(bench.sync.status.trouble).toBe("answers");
    server.spoil = (name, args) => [name, args];
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("a conversation that the answer leaves out is not written in part", async () => {
    const server = filled(1);
    const old = server.add(server.archive, START / 1000 - 200 * 86_400, { thread: "long" });
    const bench = await phoneOf(server);
    const { writes } = bench;
    const { id } = server.add(server.inbox, START / 1000, { thread: "long" });
    server.change((touch) => { touch(server.data.messages.get(id)!); });
    server.spoil = (name, args) => [name, name === "Thread/get" ? { ...args, list: [] } : args];
    expect(await bench.sync.hear()).toBe(false);
    expect([bench.writes, bench.sync.status.trouble]).toEqual([writes, "answers"]);
    server.spoil = (name, args) => [name, args];
    await bench.quiet();
    expect((await bench.rows.known([id, old.id])).size).toBe(2);
  });

  it("gives its answer although the request was cut: nothing is written after closing", async () => {
    const server = filled(120);
    const bench = await phoneOf(server, { small: true });
    server.isDeaf = true;
    const change = (): void => {
      server.change((touch) => {
        for (const message of server.live()) {
          message.keywords = {};
          touch(message);
        }
      });
    };
    // When the answer comes.
    change();
    let { writes } = bench;
    server.between = () => { bench.sync.close(); };
    expect(await bench.sync.hear()).toBe(false);
    await settled();
    expect(bench.writes).toBe(writes);
    server.between = () => undefined;
    // Between two parts of what it brought.
    await bench.restart();
    ({ writes } = bench);
    bench.kill = () => {
      bench.sync.close();
      return undefined;
    };
    expect(await bench.sync.hear()).toBe(false);
    await settled();
    expect(bench.writes).toBe(writes + 1);
    bench.kill = () => undefined;
    // While it looks at what there is, before the only part.
    await bench.restart();
    await bench.quiet();
    server.change((touch) => { touch(server.live()[0]!); });
    ({ writes } = bench);
    const known = bench.rows.known.bind(bench.rows);
    bench.rows.known = (ids) => {
      bench.sync.close();
      return known(ids);
    };
    expect(await bench.sync.hear()).toBe(false);
    await settled();
    expect(bench.writes).toBe(writes);
    await bench.restart();
    await bench.quiet();
    expect(await bench.differences()).toEqual([]);
  });

  it("no alarm stays when the app leaves the screen in the middle of a failure", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.fault = () => "before";
    await bench.sync.hear();
    bench.alarms = [];
    server.fault = () => {
      bench.sync.setFront(false);
      return "before";
    };
    await bench.sync.hear();
    await settled();
    expect(bench.alarms).toEqual([]);
  });

  it("a copy that is erased while it is written is not known any more", async () => {
    const server = filled(3);
    const bench = await phoneOf(server);
    server.change(() => server.add(server.inbox, START / 1000));
    bench.kill = () => {
      bench.sync.reset();
      bench.sync.setFront(false);
      return undefined;
    };
    await bench.sync.hear();
    await settled(() => !isRunning(bench.sync));
    expect(bench.sync.status.phase).toBe("empty");
    bench.kill = () => undefined;
  });

  it("nor when it leaves with something else that waits for its pause", async () => {
    const server = filled(3);
    const bench = await new PhoneBench(server).open();
    server.spoil = (name, args) => (name === "Email/query" ? ["error", { type: "unsupportedFilter" }] : [name, args]);
    await bench.sync.hear();
    await settled(() => !isRunning(bench.sync));
    expect(bench.alarms).toHaveLength(1);
    bench.alarms = [];
    server.change(() => server.add(server.inbox, START / 1000));
    // At the last thing that the round does.
    bench.kill = () => {
      bench.sync.setFront(false);
      return undefined;
    };
    await bench.sync.hear();
    await settled(() => !isRunning(bench.sync));
    expect(bench.alarms).toEqual([]);
    bench.kill = () => undefined;
  });
});

describe("a walk", () => {
  it("at each step says that it has what it has, and not a second that is cut", async () => {
    const server = filled(0);
    server.limits.query = 7;
    for (let n = 0; n < 200; n += 1) server.add(n % 2 === 0 ? server.inbox : server.archive, START / 1000 - Math.floor(n / 10) + [0, 0.5][n % 2]!);
    const bench = await phoneOf(server);
    expect(bench.lies).toEqual([]);
    expect(await bench.differences()).toEqual([]);
  });

  it("stops at the most of a folder that is kept, and in a second that nobody can walk to its end, and says no more than that", async () => {
    const server = filled(0);
    const cut = server.folder("Imported");
    for (let n = 0; n < 700; n += 1) server.add(cut, START / 1000 - 500);
    for (let n = 0; n < 20; n += 1) {
      server.add(cut, START / 1000 - 1000 - n);
      server.add(cut, START / 1000 - n);
    }
    for (let n = 0; n < 1500; n += 1) server.add(server.inbox, START / 1000 - n);
    const bench = await phoneOf(server, { most: 500 });
    expect(bench.sync.covered({ kind: "folder", mailboxId: cut })).toBe(START / 1000 - 499);
    expect(await bench.rows.countIn(server.inbox)).toBeLessThan(900);
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.inbox })).toBeGreaterThan(START / 1000 - 900);
    expect(bench.lies).toEqual([]);
  });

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

  describe("asks for the next page while it writes the one before", () => {
    const PAGE = "Email/query,Email/get,Thread/get";
    /** Stops at the write of the second page, until it is told to go on. */
    async function halted(): Promise<{ readonly bench: PhoneBench; readonly server: ReturnType<typeof filled>; readonly pages: () => number; readonly go: () => void }> {
      const server = filled(900);
      const bench = await new PhoneBench(server).open();
      const pages = (): number => server.requests.filter((names) => names.join() === PAGE).length;
      const write = bench.rows.write.bind(bench.rows);
      let go: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { go = resolve; });
      jest.spyOn(bench.rows, "write").mockImplementation(async (change) => {
        if (pages() >= 2) await held;
        await write(change);
      });
      await settled(() => pages() >= 3);
      return { bench, server, pages, go };
    }

    it("one, and no more, and uses it", async () => {
      const { bench, server, pages, go } = await halted();
      for (let turns = 0; turns < 50; turns += 1) await settled();
      expect(pages()).toBe(3);
      go();
      await bench.quiet();
      expect(await bench.differences()).toEqual([]);
      const asked = server.requests.filter((names) => names.join() === PAGE).length;
      // Both folders in pages of two hundred, and the short one at the beginning: none was asked for twice.
      expect(asked).toBeLessThanOrEqual(12);
    });

    it("and lets go of it when there is something to hear: it is of before", async () => {
      const { bench, server, go } = await halted();
      const leaving = server.live().filter(({ folder }) => folder === server.inbox)[300]!;
      server.change((touch) => {
        leaving.isDead = true;
        touch(leaving);
      });
      void bench.sync.hear();
      go();
      await bench.quiet();
      expect((await bench.rows.known([leaving.id])).size).toBe(0);
      expect([bench.lies, await bench.differences()]).toEqual([[], []]);
    });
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

  it("a folder that was all here is not any more when its oldest mail leaves, and one that loses nothing is", async () => {
    const server = filled(3);
    const young = server.folder("Young");
    server.add(young, START / 1000);
    server.add(server.archive, START / 1000 - 85 * 86_400);
    const bench = await phoneOf(server);
    bench.now += 7 * DAY;
    await bench.quiet();
    expect(await bench.rows.countIn(server.archive)).toBe(3);
    expect(bench.sync.covered({ kind: "folder", mailboxId: server.archive })).toBe(bench.now / 1000 - WINDOW_DAYS * 86_400);
    expect(bench.sync.covered({ kind: "folder", mailboxId: young })).toBeNull();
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

it("an old server: a page that is not the last one is a gap, and only a folder seen to its end is said to be here", async () => {
  const server = filled(3, new MailServer("old"));
  server.add(server.archive, START / 1000 - 200 * 86_400);
  const bench = await phoneOf(server);
  const covered = [server.inbox, server.archive].map((id) => bench.sync.covered({ kind: "folder", mailboxId: id }));
  expect(covered).toEqual([null, undefined]);
  server.limits.changes = 2;
  for (let n = 1; n < 6; n += 1) {
    bench.now += 1000;
    server.change(() => server.add(server.inbox, START / 1000 + n));
  }
  await bench.sync.hear();
  await settled(() => bench.sync.status.phase === "equal");
  expect(await bench.differences()).toEqual([]);
});

it("an old server: a folder with something that is not kept is not said to be all here, whatever its last page brings", async () => {
  const server = filled(0, new MailServer("old"));
  server.limits.query = 4;
  for (let n = 0; n < 9; n += 1) server.add(server.archive, START / 1000 - (n % 2 === 0 ? 0 : 200) * 86_400, { written: START / 1000 - n });
  const bench = await phoneOf(server);
  expect(bench.sync.covered({ kind: "folder", mailboxId: server.archive })).toBeUndefined();
  expect(await bench.rows.countIn(server.archive)).toBe(5);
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
  function live(server: MailServer, random: (below: number) => number, now: number, isStraight: boolean): void {
    const { folders } = server.data;
    const folder = (): string => folders[random(folders.length)]?.id ?? "";
    const all = server.live();
    const some = (count: number): readonly Message[] => Array.from({ length: Math.min(count, all.length) }, () => all[random(all.length)]!);
    const also = (): readonly string[] => (random(4) === 0 ? [folder()] : []);
    // Often in the same second, often older than what is kept, and now and then of no date that makes sense.
    const second = (): number =>
      random(60) === 0 ? [-86_400, 2 ** 33 + 1000][random(2)]! : Math.floor(now / 1000) - [random(3), random(5) * 86_400, random(200) * 86_400, 95 * 86_400][random(4)]! + [0, 0, 0.25, 0.75][random(4)]!;
    switch (random(10)) {
      case 0:
      case 1:
      case 2:
        server.change(() => {
          for (let n = 0; n <= random(4) * random(4); n += 1) {
            const [mate] = random(2) === 0 ? some(1) : [];
            // A copy has the same bytes, and often the same date.
            const [twin] = random(6) === 0 ? some(1) : [];
            const at = twin !== undefined && random(2) === 0 ? twin.second : second();
            server.add(folder(), at, { also: also(), written: isStraight ? at : second(), ...(twin === undefined ? {} : { blob: twin.blob }), ...(mate === undefined ? {} : { thread: mate.thread }) });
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
            Object.assign(message, { folder: to, also: also() });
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

  async function story(seed: number, kind: "muu" | "old", isStraight: boolean): Promise<readonly string[]> {
    const random = randomOf(seed);
    const server = new MailServer(kind);
    server.limits = { query: [3, 8, 200][random(3)]!, get: [50, 80, 500][random(3)]!, changes: [2, 7, 500][random(3)]! };
    server.now = () => START;
    server.folder("Inbox", "inbox");
    server.folder("Archive", "archive");
    server.folder("Trash", "trash");
    for (let n = 0; n < random(30); n += 1) live(server, random, START, isStraight);
    const bench = new PhoneBench(server, { small: random(2) === 0 });
    if (kind === "old") server.lag = () => [0, 0, random(100_000)][random(3)]!;
    const backups = [server.copy()];
    // It arrives without its last answers, and nobody chooses where.
    const noise = (): void => {
      server.between = () => {
        if (random(6) === 0) live(server, random, bench.now, isStraight);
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
        for (let m = 0; m < random(5); m += 1) live(server, random, bench.now, isStraight);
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
      const wrong = [...bench.lies, ...(await bench.differences())];
      if (wrong.length > 0) return [`seed ${seed}, phase ${phase}`, ...wrong];
    }
    return [];
  }

  it.each([
    ["a server with the contract", "muu", true],
    ["an old one", "old", true],
    ["an old one that sorts by another date", "old", false],
  ] as const)("%s", async (_name, kind, isStraight) => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
      expect(await story(seed, kind, isStraight)).toEqual([]);
      for (const bench of benches.splice(0)) await bench.end();
    }
  }, 3_600_000);
});
