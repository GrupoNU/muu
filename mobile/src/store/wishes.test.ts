import type { JmapClient, JmapInvocation } from "@muu/core/api/jmap";
import type { Email, Mailbox } from "@muu/core/mail/types";
import type { Wish } from "@muu/core/mail/wishes";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { ActionRows } from "./actions";
import { openDatabase, type Connection } from "./db";
import { MailRows, prepareMail } from "./mail";
import { prepareOwn } from "./own";
import type { SyncStatus } from "./sync";
import { Wishes, type Link, type Report } from "./wishes";

/** Rules of the queue that need the rounds to stand still at a moment. The rest is in state/kept*.test.ts, with the real ones. */
const START = Date.parse("2026-12-30T12:00:00Z");
const FOLDERS = [["inbox", "inbox"], ["archive", "archive"], ["Works", null]].map(([name, role]) => ({ id: `f-${name}`, name, role, parentId: null })) as unknown as readonly Mailbox[];
const email = (n: number, folder = "f-inbox", more: Partial<Email> = {}): Email => ({
  id: `m${n}`, blobId: `b${n}`, threadId: `t${n}`, mailboxIds: { [folder]: true }, keywords: {}, receivedAt: new Date(START - n * 1000).toISOString().replace(".000Z", "Z"), from: [], ...more,
});
const archive = (...ids: string[]): Wish => ({ kind: "move", ids, from: "f-inbox", to: "f-archive" });
const star = (id: string, value = true): Wish => ({ kind: "keywords", ids: [id], set: { $flagged: value } });

let folder: string;
let connections: Connection[];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "muu-wishes-"));
  connections = [];
});
afterEach(async () => {
  for (const one of connections) await one.close();
  rmSync(folder, { recursive: true, force: true });
});
const calm = async (): Promise<void> => {
  for (let n = 0; n < 30; n += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** The queue, with rounds and a server that are what a test says. */
class Bench {
  now = START;
  epoch = "e1";
  readonly sync = { rounds: 0, heardEpoch: "e1" as string | null | undefined, copyEpoch: "e1" as string | null | undefined, folders: FOLDERS, status: { phase: "equal" } as SyncStatus };
  readonly asked: (readonly [string, Record<string, unknown>])[] = [];
  /** What it answers to `Email/get`. */
  there: readonly Email[] = [];
  epochs = 0;
  snoozedName: string | undefined = "Snoozed";
  readonly reports: Report[] = [];
  copy!: MailRows;
  wishes!: Wishes;

  async open(...mail: Email[]): Promise<this> {
    const [own, copy] = await Promise.all((["own", "mail"] as const).map((kind) => openDatabase(nodeDriver(), { folder, key: "ab".repeat(32), kind })));
    connections.push(own!, copy!);
    await prepareOwn(own!);
    await prepareMail(copy!);
    this.copy = new MailRows(copy!);
    await this.copy.write({ mailboxes: FOLDERS, emails: mail });
    this.wishes = this.again();
    this.wishes.setFront(true);
    this.wishes.attach(this.link);
    await calm();
    return this;
  }

  /** The queue over what is on the disk. */
  again(): Wishes {
    return new Wishes({
      signInId: "ana", rows: () => Promise.resolve(new ActionRows(connections[0]!)), exists: () => Promise.resolve(true),
      onChange: () => undefined, onReport: (report) => this.reports.push(report), now: () => this.now, timer: () => undefined,
    });
  }

  private get link(): Link {
    const call = (calls: readonly JmapInvocation[]): Promise<unknown> => {
      for (const [name, args] of calls) this.asked.push([name, args]);
      return Promise.resolve({
        sessionState: this.epoch,
        methodResponses: calls.map(([name, args, id]) => {
          const ids = (args.ids ?? []) as readonly string[];
          return name === "Email/get" ? [name, { list: this.there.filter((one) => ids.includes(one.id)) }, id] : name === "Mailbox/get" ? [name, { list: FOLDERS }, id] : [name, { updated: args.update }, id];
        }),
      });
    };
    return {
      client: { call } as unknown as JmapClient, accountId: "a1", copy: () => Promise.resolve(this.copy), mailboxes: () => FOLDERS, snoozedName: () => this.snoozedName, hours: () => ({}),
      sync: Object.assign(this.sync, {
        ready: () => Promise.resolve(), hear: () => Promise.resolve(true),
        askEpoch: () => {
          this.epochs += 1;
          return Promise.resolve(this.epoch);
        },
      }),
    };
  }

  times(name: string): number {
    return this.asked.filter(([one]) => one === name).length;
  }
  get moved(): readonly unknown[] {
    return this.asked.filter(([name]) => name === "Email/set").map(([, { update }]) => update);
  }
}

it("asks which epoch it is each time that the app comes back, before anything leaves", async () => {
  const bench = await new Bench().open(email(1), email(2));
  await bench.wishes.act([archive("m1")], [email(1)]).stored;
  await calm();
  expect([bench.epochs, bench.times("Email/set")]).toEqual([1, 1]);
  // Hours behind. The rounds did not hear of anything yet, and the server is another one.
  bench.wishes.setFront(false);
  bench.epoch = "e2";
  await bench.wishes.act([archive("m2")], [email(2)]).stored;
  bench.wishes.setFront(true);
  await calm();
  expect([bench.epochs, bench.times("Email/set")]).toEqual([2, 1]);
});

it("while the copy is not whole, says nothing of a message that it does not find, and asks its server once", async () => {
  const bench = await new Bench().open();
  Object.assign(bench, { epoch: "e2" });
  Object.assign(bench.sync, { heardEpoch: "e2", status: { phase: "filling" } });
  await bench.wishes.act([archive("m1")], [email(1)]).stored;
  for (let n = 0; n < 5; n += 1) {
    await bench.wishes.heard();
    await calm();
  }
  bench.sync.copyEpoch = "e2";
  for (let n = 0; n < 5; n += 1) {
    await bench.wishes.heard();
    await calm();
  }
  expect([bench.times("Email/get"), bench.reports, bench.moved]).toEqual([1, [], []]);
  // Under another id, once everything is there.
  await bench.copy.write({ emails: [email(1, "f-inbox", { id: "m9" })] });
  bench.sync.status = { ...bench.sync.status, phase: "equal" };
  await bench.wishes.heard();
  await calm();
  expect([Object.keys(bench.moved[0] ?? {}), bench.reports]).toEqual([["m9"], []]);
});

it("a folder that is not found is not another one that has its id now", async () => {
  const bench = await new Bench().open(email(1, "f-Works"));
  bench.epoch = "e2";
  bench.sync.copyEpoch = undefined;
  await bench.wishes.act([star("m1")], [email(1, "f-Works")]).stored;
  await calm();
  // Its folder is gone, its id names another one, and there somebody has a copy of the message.
  Object.assign(bench.sync, { copyEpoch: "e2", folders: FOLDERS.map((one) => (one.id === "f-Works" ? { ...one, name: "Else" } : one)) });
  await bench.copy.write({ gone: ["m1"], emails: [email(1, "f-Works", { id: "m9" })] });
  expect((await bench.wishes.over(bench.copy)).paint(email(1, "f-Works", { id: "m9" })).keywords).toEqual({});
  bench.wishes.setFront(false);
  bench.wishes.setFront(true);
  await calm();
  expect([bench.moved, bench.reports.length]).toEqual([[], 1]);
});

it("undoing a snooze without knowing which its folder is, is said", async () => {
  const bench = await new Bench().open(email(1));
  const wish: Wish = { kind: "snooze", ids: ["m1"], from: "f-inbox", until: "2100-01-01T00:00:00Z" };
  bench.sync.copyEpoch = undefined;
  const { id, stored } = bench.wishes.act([wish], [email(1)]);
  await stored;
  // As if it had left.
  (bench.wishes as unknown as { actions: { asked: number }[] }).actions[0]!.asked = START;
  bench.snoozedName = undefined;
  await bench.wishes.undo(id);
  (bench.wishes as unknown as { actions: unknown[] }).actions.shift();
  bench.sync.copyEpoch = "e1";
  await bench.wishes.heard();
  await calm();
  expect(bench.wishes.status.wrong).toEqual([{ kind: "unknown", undoing: true, messages: 1, at: START }]);
});

it("a row that nobody can read is let go once, and said", async () => {
  const bench = await new Bench().open(email(1));
  bench.sync.copyEpoch = undefined;
  await bench.wishes.act([archive("m1")], [email(1)]).stored;
  await connections[0]!.batch([["UPDATE action SET targets = 'x'"]]);
  bench.wishes.close();
  for (const _ of [1, 2]) {
    const again = bench.again();
    await again.ready();
    await calm();
    expect(again.status).toMatchObject({ unsent: 0, wrong: [{ kind: "lost", messages: 1 }] });
    again.close();
  }
});

it("a mark on two messages is not let go because one was put where there is no folder yet", async () => {
  const bench = await new Bench().open(email(1), email(2));
  bench.sync.copyEpoch = undefined;
  bench.epoch = "e2";
  // The second was snoozed here a moment before, and nobody made that folder.
  const both: Wish = { kind: "keywords", ids: ["m1", "m2"], set: { $seen: true } };
  await bench.wishes.act([both], [email(1), email(2, " snoozed")]).stored;
  bench.sync.copyEpoch = "e2";
  await bench.wishes.heard();
  await calm();
  expect([bench.moved, bench.wishes.status.wrong]).toEqual([[{ m1: { "keywords/$seen": true }, m2: { "keywords/$seen": true } }], []]);
});
