import { ApiError } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import type { Mailbox } from "@muu/core/mail/types";

import { accountKey, type AccountKey } from "../state/accounts";
import { KeptMails, type KeptMailsOptions } from "../state/keptMail";
import { NetworkSource, type Known, type MailSource } from "../state/source";
import type { Connection } from "../store/db";
import { StoreError } from "../store/db";
import { Keeper, type Owner } from "../store/keeper";
import type { MailSync } from "../store/sync";
import type { Report } from "../store/wishes";
import { SNOOZED, type ActingServer } from "./actingServer";
import { Databases } from "./ownDatabases";
import { MemoryStores } from "./stores";

export const SERVER = "https://mail.example.com";
export const START = Date.parse("2026-12-30T12:00:00Z");
export const refOf = (signInId: string): { signInId: string; server: string; accountId: string } => ({ signInId, server: SERVER, accountId: "a1" });
export const keyOf = (signInId: string): AccountKey => accountKey(refOf(signInId));

export const turn = async (isDone: () => boolean = () => true): Promise<void> => {
  const until = Date.now() + 20_000;
  do {
    await new Promise((resolve) => setImmediate(resolve));
    if (Date.now() > until) throw new Error("It did not come to that");
  } while (!isDone());
};

/** The keeper of the app, its stores and its databases, with servers in memory, and an app that can be closed at any step. */
export class ActingPhone {
  readonly stores = new MemoryStores();
  readonly databases = new Databases(this.stores);
  owners: Owner[];
  keeper!: Keeper;
  mails!: KeptMails;
  now = START;
  heard: AccountKey[] = [];
  reports: Report[] = [];
  /** Who else is told. */
  told: Pick<KeptMailsOptions, "onHeard" | "onReport" | "onWaiting"> = {};
  /** With somewhere for the files of messages, their text comes too. */
  extra: Partial<KeptMailsOptions> = {};
  /** Transactions that were made. */
  writes = 0;
  /** Closes the app around a transaction: it was not made, or it was and nobody heard. */
  kill: (file: string) => "before" | "after" | undefined = () => undefined;
  isDead = false;
  /** A server that is a real one needs more of it. */
  tick: () => Promise<void> = turn;
  private alarms: { readonly at: number; readonly work: () => void }[] = [];
  private open: Connection[] = [];
  private names = 0;

  constructor(
    signIns: readonly string[],
    private readonly accountId = "a1",
  ) {
    this.stores.now = () => this.now;
    this.owners = signIns.map((id) => ({ id, server: SERVER, address: `${id}@example.com`, ended: false, canHear: true, accounts: [{ id: accountId, address: `${id}@example.com` }] }));
  }

  /** The app opens, with its accounts known and none of its servers asked. */
  async start(): Promise<this> {
    this.isDead = false;
    let isOver = false;
    const alive = (): boolean => !this.isDead && !isOver;
    this.end = () => {
      isOver = true;
    };
    this.keeper = new Keeper({
      stores: this.stores,
      driver: async (folder, file, key) => {
        const connection = await this.databases.driver(folder, file, key);
        this.open.push(connection);
        return {
          ...connection,
          batch: async (commands) => {
            const kill = alive() ? this.kill(file) : "before";
            if (kill === "before") this.isDead ||= !isOver;
            if (!alive()) throw new StoreError("closed");
            await connection.batch(commands);
            this.writes += 1;
            if (kill === undefined) return;
            this.isDead = true;
            throw new StoreError("closed");
          },
        };
      },
      random: () => `store${(this.names += 1)}`,
      now: () => this.now,
      owners: () => this.owners,
      remember: (id, change) => {
        this.owners = this.owners.map((one) => (one.id === id ? { ...one, ...change } : one));
        return Promise.resolve();
      },
    });
    this.mails = new KeptMails({
      keeper: this.keeper,
      now: () => this.now,
      timer: (work, ms) => this.alarms.push({ at: this.now + ms, work }),
      onHeard: (key) => {
        this.heard.push(key);
        this.told.onHeard?.(key);
      },
      onReport: (key, report) => {
        this.reports.push(report);
        this.told.onReport?.(key, report);
      },
      onWaiting: (key) => this.told.onWaiting?.(key),
      ...this.extra,
    });
    await this.keeper.start();
    for (const { id, address, ended } of this.owners) if (!ended) await this.keeper.listed(id, [{ id: this.accountId, address }]);
    this.mails.setFront(true);
    return this;
  }
  private end: () => void = () => undefined;

  /** Closed, wherever it was. What was on its way to a server may still arrive. */
  async close(): Promise<void> {
    this.end();
    this.mails.close();
    this.alarms = [];
    for (let n = 0; n < 5; n += 1) await turn();
    for (const connection of this.open.splice(0)) await connection.close().catch(() => undefined);
  }

  async restart(): Promise<void> {
    await this.close();
    await this.start();
  }

  /** The mail of an account. `isOpen`: its session is, as when its server answers. */
  async keep(signInId: string, server: ActingServer, isOpen = true): Promise<MailSource> {
    const session = isOpen ? await server.session() : undefined;
    const client = {
      currentSession: session,
      call: (calls: never, _using: never, signal?: AbortSignal) => server.call(calls, signal),
      fetchSession: async (signal?: AbortSignal) => {
        const session = await server.session();
        if (signal?.aborted === true) throw new ApiError("aborted", "aborted");
        return session;
      },
    } as unknown as JmapClient;
    // The app asks its server for them when the copy has none.
    const mailboxes = (): readonly Mailbox[] => ((this.mails as unknown as { readonly all: ReadonlyMap<string, { readonly sync: MailSync }> }).all.get(keyOf(signInId))?.sync.folders.length === 0 ? server.mailboxes() : []);
    const known = (): Known => ({ mailboxes: mailboxes(), snoozed: server.data.folders.find(({ name }) => name === SNOOZED)?.id, snoozedName: SNOOZED, hours: Object.fromEntries(server.snoozes), muted: [...server.muted] });
    return this.keepOver(signInId, client, known, () => ({ ...known(), mailboxes: server.mailboxes() }));
  }

  keepOver(signInId: string, client: JmapClient, known: () => Known, atServer = known): MailSource {
    const { accountId } = this;
    const network = new NetworkSource(keyOf(signInId), client, accountId, atServer, () => Promise.resolve());
    return this.mails.keep({ account: { key: keyOf(signInId), ref: { ...refOf(signInId), accountId } }, client, source: network, known });
  }

  /** Time goes by, and what waited for it is done. */
  async pass(ms: number): Promise<void> {
    this.now += ms;
    const due = this.alarms.filter(({ at }) => at <= this.now);
    this.alarms = this.alarms.filter(({ at }) => at > this.now);
    for (const { work } of due) work();
    await turn();
  }

  /** What is in `own.db` of an account. */
  actions(signInId: string): readonly Record<string, unknown>[] {
    const store = this.owners.find(({ id }) => id === signInId)?.store ?? "";
    const own = this.stores.held.get(store)?.accounts[0]?.own;
    return own === undefined ? [] : this.databases.sql(own, "SELECT * FROM action ORDER BY seq");
  }

  /** What waits for its server, and is not there only because the person has to say it again. */
  private left(signInId: string): readonly unknown[] {
    return this.actions(signInId).filter(({ signin, made, answered }) => answered !== null || (signin === signInId && this.now - Number(made) < 30 * 86_400_000));
  }

  /** Until nothing is left to send nor to hear. */
  async equal(signInId: string): Promise<void> {
    const key = keyOf(signInId);
    for (let turns = 0; turns < 60; turns += 1) {
      for (let n = 0; n < 400; n += 1) {
        if (this.isDead) return;
        if (this.mails.status(key)?.phase === "equal" && this.left(signInId).length === 0) return;
        await this.tick();
      }
      // What rested was a pause.
      await this.pass(turns < 20 ? 61_000 : 3_700_000);
      this.mails.setFront(false);
      this.mails.setFront(true);
    }
    throw new Error(`It does not end: ${JSON.stringify([this.mails.status(key), this.mails.waiting(key), this.actions(signInId)])}`);
  }
}

/** The same server through HTTP, as the client of the app asks it. Without anything else that an account may have. */
export function overHttp(server: ActingServer, address: string): typeof fetch {
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  return async (input, init) => {
    const url = typeof input === "string" ? input : "";
    if (url.includes("/.well-known/jmap")) {
      const session = await server.session().catch(() => Promise.reject(new TypeError("offline")));
      const accounts = { a1: { name: address, isPersonal: true, isReadOnly: false, accountCapabilities: {} } };
      return json({ ...session, accounts, primaryAccounts: { "urn:ietf:params:jmap:mail": "a1" }, username: address, apiUrl: `${SERVER}/jmap/api` });
    }
    if (typeof init?.body !== "string") {
      if (server.fault() !== undefined) throw new TypeError("offline");
      return new Response("", { status: 404 });
    }
    const { methodCalls } = JSON.parse(init.body) as { readonly methodCalls: Parameters<ActingServer["call"]>[0] };
    return json(await server.call(methodCalls, init.signal ?? undefined).catch(() => Promise.reject(new TypeError("offline"))));
  };
}
