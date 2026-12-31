import { JmapClient } from "@muu/core/api/jmap";
import { fetchMailboxes } from "@muu/core/mail/api";
import { fetchIdentities, type Identity } from "@muu/core/mail/write";
import type { Mailbox } from "@muu/core/mail/types";

import type { LocalDraft } from "../compose/draft";
import { DraftFiles, type DraftFolder } from "../compose/draftFiles";
import { fileBody } from "../compose/fileBody";
import { MemoryWriting } from "../compose/memoryWriting";
import { newMessage } from "../compose/quote";
import { Writing, type Reach } from "../compose/writing";
import { DemoServer, type DemoServerData } from "../demo/server";
import type { AccountRef } from "../state/accounts";

/** Time that only passes when the test says so. */
export class Clock {
  now = Date.parse("2026-12-24T12:00:00Z");
  private timers: { at: number; work: () => void }[] = [];

  readonly setTimer = (work: () => void, ms: number): unknown => {
    const timer = { at: this.now + ms, work };
    this.timers.push(timer);
    return timer;
  };
  readonly clearTimer = (timer: unknown): void => {
    this.timers = this.timers.filter((one) => one !== timer);
  };

  async pass(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await rest();
      const next = this.timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      this.now = Math.max(this.now, next.at);
      this.clearTimer(next);
      next.work();
    }
    this.now = end;
    await rest();
  }

  /** The app died: nothing of it runs any more. */
  stop(): void {
    this.timers = [];
  }
}

/** Until everything that can go on by itself has. */
export async function rest(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

export const ANA: AccountRef = { server: "https://mail.example.com", signInId: "ana", accountId: "a1" };
export const EVA: AccountRef = { server: "https://mail.example.net", signInId: "eva", accountId: "a1" };

const company = (ref: AccountRef, address: string): DemoServerData => ({
  origin: ref.server,
  username: address,
  branding: {},
  accounts: [
    {
      id: ref.accountId,
      address,
      ownerName: address.split("@")[0] ?? "",
      mailboxes: (["inbox", "drafts", "sent", "trash", "archive"] as const).map((role) => ({ id: role, name: role, role })),
      emails: [],
      submissions: [],
      prefs: {},
    },
  ],
});

export type Moment = "before" | "after";

/** What a test sees and does of the phone's disk. */
export interface BenchDisk {
  readonly held: Map<string, string>;
  /** No room, or no key. */
  broken: boolean;
  seal: (path: string, text: string) => Promise<void>;
  start(signIns: readonly string[]): Promise<BenchFiles>;
}
export type BenchFiles = DraftFolder & Pick<DraftFiles, "erase" | "adopt">;

class SealedDisk extends MemoryWriting implements BenchDisk {
  start(): Promise<BenchFiles> {
    return Promise.resolve(new DraftFiles(this));
  }
}

/** Two accounts on two servers, a phone, and a connection that fails when told. */
export class SendingBench {
  readonly clock = new Clock();
  /** Where a phone keeps what is being written: sealed files, or databases (ownBench.ts). */
  static disks: (bench: SendingBench) => BenchDisk = () => new SealedDisk();
  readonly disk: BenchDisk = SendingBench.disks(this);
  readonly servers = new Map(
    [
      [ANA, "ana@example.com"] as const,
      [EVA, "eva@example.net"] as const,
    ].map(([ref, address]) => [ref.signInId, { ref, server: new DemoServer(company(ref, address), () => this.clock.now) }]),
  );
  /** Loses a request on its way there ("before"), or its answer ("after"). */
  lose: (methods: readonly string[], moment: Moment) => boolean = () => false;
  offline = false;
  /** The copies that were looked at for the place they were made in, and whether it could be taken out. */
  readonly cleaned: string[] = [];
  canForget = true;
  /** Requests that are neither lost nor there: on their way, until {@link arriveLate}. */
  hold: (methods: readonly string[]) => boolean = () => false;
  private readonly held: (() => Promise<unknown>)[] = [];
  /** Each method call that reached a server: which one, its name and its arguments. */
  readonly log: { readonly to: string; readonly name: string; readonly args: Record<string, unknown> }[] = [];
  private readonly reaches = new Map<string, Reach>();
  private names = 0;
  writing!: Writing;
  files!: BenchFiles;

  static async open(): Promise<SendingBench> {
    const bench = new SendingBench();
    for (const { ref } of bench.servers.values()) await bench.connect(ref);
    await bench.start();
    return bench;
  }

  private readonly fetchTo =
    (signInId: string): typeof fetch =>
    async (input, init) => {
      const upload = (input as string).includes("/jmap/upload/");
      const calls = upload || init?.body === undefined ? [] : (JSON.parse(init.body as string) as { methodCalls: [string, Record<string, unknown>][] }).methodCalls;
      const methods = upload ? ["upload"] : calls.map(([name]) => name);
      if (this.offline || this.lose(methods, "before")) throw new TypeError("offline");
      const server = this.servers.get(signInId)?.server;
      if (server === undefined) throw new Error("no such server");
      if (this.hold(methods)) {
        this.held.push(() => server.fetch(input, init));
        throw new TypeError("offline");
      }
      for (const [name, args] of calls) this.log.push({ to: signInId, name, args });
      if (upload) this.log.push({ to: signInId, name: "upload", args: {} });
      const answer = await server.fetch(input, init);
      if (this.offline || this.lose(methods, "after")) throw new TypeError("offline");
      return answer;
    };

  async connect(ref: AccountRef, change: Partial<Reach> = {}): Promise<void> {
    const fetchImpl = this.fetchTo(ref.signInId);
    const client = new JmapClient(undefined, { baseUrl: ref.server, fetchImpl });
    await client.fetchSession();
    const mailboxes: readonly Mailbox[] = await fetchMailboxes(client, ref.accountId);
    const identities: readonly Identity[] = await fetchIdentities(client, ref.accountId);
    this.reaches.set(ref.signInId, { client, fetchImpl, mailboxes, identities, readOnly: false, undoSeconds: 10, ...change });
  }

  /** What was held gets there, when nobody waits for it any more. */
  async arriveLate(): Promise<void> {
    for (const request of this.held.splice(0)) await request();
  }

  disconnect(ref: AccountRef): void {
    this.reaches.delete(ref.signInId);
  }

  /** The app starts, on whatever the last one left. */
  async start(signIns: readonly string[] = [...this.servers.keys()]): Promise<void> {
    this.files = await this.disk.start(signIns);
    this.writing = new Writing({
      files: this.files,
      reach: ({ signInId }) => this.reaches.get(signInId),
      random: () => `id${(this.names += 1)}`,
      upload: fileBody,
      forgetPlace: (path) => {
        this.cleaned.push(path);
        return Promise.resolve(this.canForget);
      },
      now: () => this.clock.now,
      setTimer: this.clock.setTimer,
      clearTimer: this.clock.clearTimer,
    });
    await this.writing.load(signIns);
    await rest();
  }

  /** The system closes the app without a word, and the person opens it again. */
  async kill(): Promise<void> {
    this.writing.close();
    this.clock.stop();
    const before = this.offline;
    // What it was asking goes nowhere.
    this.offline = true;
    await rest();
    this.offline = before;
    await this.start();
  }

  async write(ref: AccountRef, change: Partial<LocalDraft> = {}): Promise<string> {
    const id = `d${(this.names += 1)}`;
    const { draft } = newMessage({ account: ref, id, now: this.clock.now, newId: () => id, identities: [], ownAddresses: [], signature: undefined });
    await this.writing.begin(draft);
    this.writing.edit(id, (one) => ({
      ...one,
      to: [{ name: "Bea", email: "bea@example.org" }],
      subject: "Hola",
      body: { text: "Hola Bea", spans: [] },
      ...change,
    }));
    return id;
  }

  /** What the server of an account holds in a folder, newest last. */
  async inside(ref: AccountRef, role: string): Promise<readonly Record<string, unknown>[]> {
    const { server } = this.servers.get(ref.signInId) ?? {};
    const answer = await server?.fetch(`${ref.server}/jmap/api`, {
      method: "POST",
      body: JSON.stringify({ methodCalls: [["Email/get", { accountId: ref.accountId, ids: null }, "g"]] }),
    });
    const body = (await answer?.json()) as { methodResponses: [string, { list: Record<string, unknown>[] }][] };
    return (body.methodResponses[0]?.[1].list ?? []).filter((email) => (email.mailboxIds as Record<string, boolean>)[role] === true);
  }

  async submissions(ref: AccountRef): Promise<readonly { readonly emailId: string; readonly undoStatus: string }[]> {
    const { server } = this.servers.get(ref.signInId) ?? {};
    const answer = await server?.fetch(`${ref.server}/jmap/api`, {
      method: "POST",
      body: JSON.stringify({ methodCalls: [["EmailSubmission/get", { accountId: ref.accountId, ids: null }, "g"]] }),
    });
    const body = (await answer?.json()) as { methodResponses: [string, { list: { emailId: string; undoStatus: string }[] }][] };
    return body.methodResponses[0]?.[1].list ?? [];
  }

  /** How many messages really left for somebody. */
  async left(ref: AccountRef): Promise<number> {
    return (await this.submissions(ref)).filter(({ undoStatus }) => undoStatus !== "canceled").length;
  }
}
