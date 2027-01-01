import { ApiError, apiErrorFromThrown } from "@muu/core/api/errors";
import { MUU_DEFAULT_BRANDING } from "@muu/core/branding/branding";
import {
  beginSignIn,
  exchangeCode,
  readCallback,
  refreshSession,
  registerClient,
  revokeSession,
  SignInError,
  type AppIdentity,
  type DeviceTokens,
  type SignInTransport,
} from "@muu/core/signin/authorization";
import {
  deviceFetch,
  type SessionOver,
  type TokenSource,
} from "@muu/core/signin/deviceFetch";
import { discoverMuu, type DiscoveryResult, type MuuServer, type SrvResolver } from "@muu/core/signin/discovery";
import type { DeviceCrypto } from "@muu/core/signin/proof";
import type { Pause } from "@muu/core/api/patience";

import type { DraftFiles, DraftFolder } from "../compose/draftFiles";
import { OwnDrafts } from "../compose/ownDrafts";
import type { HeldKey, KeyRing } from "../device/keys";
import type { Vault } from "../device/vault";
import { addressOf } from "../net/fetchAdapter";
import { Pusher, type NoticesPhone } from "../push/pusher";
import { safe, type MailFiles } from "../reader/files";
import { accountKey, type Account } from "../state/accounts";
import { KeptMails, type KeptMailsOptions } from "../state/keptMail";
import type { Connection } from "../state/mailStore";
import type { Driver } from "../store/db";
import type { SealedFiles } from "../store/files";
import { Keeper, MOST_DAYS, type Erasure, type Owner } from "../store/keeper";
import { within, type Timer } from "../store/limit";
import type { Order, OrderReason, Stores } from "../store/stores";
import { Records, type Ended, type Farewell, type FormerRecord, type SignInRecord, type Unclaimed } from "./records";

/** The parts of the phone a sign-in needs. Tests bring their own. */
export interface Phone {
  readonly app: AppIdentity;
  readonly fetchImpl: typeof fetch;
  readonly crypto: DeviceCrypto;
  readonly keys: KeyRing;
  readonly vault: Vault;
  /** Attachments and pictures of the mail somebody opened, by sign-in. */
  readonly files?: Pick<MailFiles, "erase" | "clean"> | undefined;
  /** What somebody was writing, by sign-in. */
  readonly drafts?: DraftFiles | undefined;
  /** The folders and the keys of the mail that is kept, and how a database is opened in them. */
  readonly stores?: Stores | undefined;
  readonly driver?: Driver | undefined;
  /** What keeping the mail needs besides. Without it, none is. */
  readonly keeping?: Keeping | undefined;
  /** Notices with the app closed. Undefined in a build, or on a phone, that has none. */
  readonly notices?: NoticesPhone | undefined;
  readonly setTimer?: Timer | undefined;
  /** The system's browser sheet. Resolves to the address it came back with, or undefined when it was closed. */
  readonly openPage: (url: string, redirectUri: string) => Promise<string | undefined>;
  readonly resolveSrv?: SrvResolver;
  readonly isOnline?: () => Promise<boolean>;
  readonly pauseImpl?: Pause;
  /**
   * Whether this is the first start since the app was installed, asked once. On
   * iOS the keychain outlives the app: somebody who deleted it, and with it their
   * accounts, must not find them there on installing it again.
   */
  readonly isNewInstall?: () => boolean;
  readonly now?: () => number;
}

export interface Keeping {
  /** The files that messages bring. */
  readonly sealed: SealedFiles;
  /** Data that costs money, or that nobody knows whether it does. */
  readonly isMetered: () => boolean;
  /** A phone with little memory (docs/specs/L2-mobile-store.md §10.1). */
  readonly isSmall: boolean;
  /** Tells when the phone is short of memory, until what it gives is called. */
  readonly onMemory?: (listener: () => void) => () => void;
}

/** What stopped a sign-in, as codes: the server's, or one of these. */
export interface SignInProblem {
  readonly code: string;
  readonly reason?: string | undefined;
}
export const OFFLINE = "offline";
export const BUSY = "busy";
export const INSECURE = "insecure";
export const NO_BROWSER = "no_browser";
export const NOT_OPENED = "page_not_opened";

/** Discovery's answers, and the one only the phone's own network code can give. */
export type Found = DiscoveryResult | { readonly status: "insecure"; readonly domain: string; readonly host: string };

export type SignInOutcome =
  | { readonly kind: "done"; readonly id: string }
  /** The person closed the page, or went back on it. They know why. */
  | { readonly kind: "closed" }
  | { readonly kind: "failed"; readonly problem: SignInProblem };

export interface SignInsState {
  readonly loaded: boolean;
  readonly signIns: readonly SignInRecord[];
}

/** How often a session that ended is asked about while the app stays open. */
const ASK_AGAIN_MS = 60 * 60_000;

/** Renewed this long before it expires, when it is in use. */
const EARLY_MS = 5 * 60_000;

/**
 * What is on the phone without the stores is erased this long after an order, whether or not
 * they answer (docs/specs/L2-mobile-store.md §6.2). Nor does the app wait longer to open.
 */
const LIMIT_MS = 5_000;
/** Of them, for the record to say it too. */
const TELL_MS = 1_000;
/** For an old session to say if there was an order, before the same person enters again. */
const ASK_OLD_MS = 30_000;

/** `removed` is this app's own, and no server's: the person took the account off the phone. */
export const REMOVED = "removed";

/** What a server says of a session that may have ended. `silent`: nothing. */
type Verdict = "wipe" | "over" | "open" | "unknown" | "silent";

const DAY_MS = 24 * 60 * 60_000;

/** A code is good for ten minutes; so is waiting for one. */
const PENDING_MS = 10 * 60_000;

/**
 * Every sign-in on this phone: adding, entering again, ending and erasing.
 *
 * The sessions themselves are used through {@link connection}, which is all the
 * mail store sees of them.
 */
export class SignIns {
  private state: SignInsState = { loaded: false, signIns: [] };
  private readonly listeners = new Set<() => void>();
  private readonly records: Records;
  private busy = false;
  /** Several requests learn at once that a session is over. */
  private readonly ending = new Set<string>();
  private opened: { readonly settle: (url: string | undefined) => void; readonly again: () => void } | undefined;

  /** The tokens in use, and the one renewal that may be under way for each sign-in. */
  private readonly tokens = new Map<string, DeviceTokens>();
  private readonly renewals = new Map<string, Promise<DeviceTokens>>();
  /** What the mail store wants to know about each one. */
  private readonly watchers = new Map<string, Watcher>();
  private farewell: Promise<void> | undefined;
  /** Being erased: nothing writes a token of theirs any more. */
  private readonly leaving = new Set<string>();
  private readonly asked = new Map<string, number>();
  /** What becomes of the mail that is kept, and of what somebody was writing. */
  readonly keeper: Keeper | undefined;
  /** What somebody was writing, in the stores. Undefined on a phone without them. */
  readonly own: OwnDrafts | undefined;
  /** The same, wherever this phone keeps it. */
  readonly drafts: DraftFolder | undefined;
  /** What tells the servers where this phone is. */
  readonly pusher: Pusher | undefined;
  private former: readonly FormerRecord[] = [];
  private askingFormer: Promise<void> | undefined;
  private endingUnclaimed: Promise<void> | undefined;

  constructor(private readonly phone: Phone) {
    this.records = new Records(phone.vault);
    this.keeper =
      phone.stores === undefined
        ? undefined
        : new Keeper({
            stores: phone.stores,
            driver: phone.driver,
            setTimer: phone.setTimer,
            small: phone.keeping?.isSmall === true,
            random: () => phone.crypto.random(12),
            now: () => this.now(),
            owners: () => this.state.signIns.map(ownerOf),
            remember: (id, change) => this.change(id, change, true),
          });
    this.own =
      this.keeper === undefined || phone.driver === undefined || phone.drafts === undefined
        ? undefined
        : new OwnDrafts({
            keeper: this.keeper,
            old: phone.drafts,
            now: () => this.now(),
            setTimer: phone.setTimer,
            writer: (id) => {
              const item = this.find(id);
              return item === undefined
                ? undefined
                : {
                    server: item.server.issuer,
                    store: item.store,
                    accounts: item.accounts.map(({ ref }) => ref.accountId),
                    formerly: item.formerly ?? [],
                    asDrafts: item.asDrafts ?? [],
                    isAgain: item.again === true,
                  };
            },
            areDrafts: (id, accountId) => this.change(id, { asDrafts: this.find(id)?.asDrafts?.filter((one) => one !== accountId) ?? [] }, true),
            former: (store) => {
              const found = this.former.find(({ record }) => record.store === store);
              return found === undefined ? undefined : found.verdict === undefined || found.verdict === "wipe" ? "waiting" : found.verdict === "answered" ? "answered" : undefined;
            },
          });
    this.drafts = this.own ?? phone.drafts;
    this.pusher =
      phone.notices === undefined
        ? undefined
        : new Pusher({ ...phone.notices, vault: phone.vault, fetchImpl: phone.fetchImpl, sha256: (text) => phone.crypto.sha256(text), now: () => this.now(), timer: phone.setTimer });
  }

  /** The native half of the notices. Undefined with {@link pusher}. */
  get notices(): NoticesPhone["native"] | undefined {
    return this.phone.notices?.native;
  }

  /** The mail of every sign-in, kept on the phone. Undefined on one that cannot. There is one: two would write over each other. */
  keepMail(told: Pick<KeptMailsOptions, "onHeard" | "onReport" | "onWaiting" | "onTrouble">): KeptMails | undefined {
    const { keeper } = this;
    const { driver, keeping, crypto, setTimer } = this.phone;
    if (keeper === undefined || driver === undefined || keeping === undefined) return undefined;
    const { sealed, isMetered, isSmall } = keeping;
    return new KeptMails({ ...told, keeper, sealed: { files: sealed, random: () => crypto.random(16) }, isMetered, small: isSmall, now: () => this.now(), ...(setTimer === undefined ? {} : { timer: setTimer }) });
  }

  /** Told when the phone is short of memory. Gives how to stop listening. */
  onMemory(listener: () => void): (() => void) | undefined {
    return this.phone.keeping?.onMemory?.(listener);
  }

  /** The answer, or `late`. What was asked goes on by itself. */
  private limited<T, L>(work: Promise<T>, late: L, ms = LIMIT_MS): Promise<T | L> {
    return within(work, ms, late, this.phone.setTimer);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): SignInsState => this.state;

  private publish(signIns: readonly SignInRecord[]): void {
    this.state = { loaded: true, signIns };
    for (const listener of this.listeners) listener();
  }

  private replace(item: SignInRecord): void {
    this.publish(this.state.signIns.map((other) => (other.id === item.id ? item : other)));
  }

  find(id: string): SignInRecord | undefined {
    return this.state.signIns.find((item) => item.id === id);
  }

  /** Reads what is on the phone, and finishes erasing what a crash interrupted. */
  async load(): Promise<void> {
    let signIns = await this.records.load();
    // What messages brought is kept while the app is open, and no longer. Before
    // anybody can open one again.
    await this.phone.files?.clean(0).catch(() => undefined);
    if (this.phone.isNewInstall?.() === true) {
      for (const item of signIns) {
        await this.leaveBehind(item);
        // The record first: this is the only start that knows that it is a new installation.
        await this.records.remove(item.id).catch(() => undefined);
        await this.erase(item.id);
      }
      await this.records.erasePending();
      signIns = [];
    }
    // Without them something set aside could come back without its server having been asked.
    // One that is still a sign-in of the phone was being replaced when the app was closed.
    const here = new Set(signIns.map(({ id }) => id));
    const former = await this.records.former();
    this.former = former.filter(({ record }) => !here.has(record.id));
    if (this.former.length < former.length) await this.records.saveFormer(this.former);
    this.publish(signIns);
    // A phone whose Keystore hangs opens the app all the same, and asks its servers.
    const asked = this.keeper?.orders().catch(() => []) ?? Promise.resolve([]);
    const orders = await this.limited(asked, undefined);
    await this.endOrders(orders ?? []);
    for (const { id, ended } of this.state.signIns) {
      if (ended?.wipe !== true || ended.erased) continue;
      if (ended.reason === REMOVED) await this.remove(id);
      else await this.end(id, ended);
    }
    await this.sweep();
    // Now that it is known who is here.
    const start = (): Promise<void> => this.startStores().catch(() => undefined);
    if (orders !== undefined) await this.limited(start(), undefined);
    // Late, and obeyed all the same: before anything of the stores is put in order.
    else void asked.then((late) => this.endOrders(late)).then(start, start);
    void this.sayGoodbye();
    void this.askAboutEnded();
  }

  /**
   * Drafts sealed before there were databases, whose sign-in is not here. A record that is
   * missing is not an order, so they stay; but no order can reach them, and in a lost phone
   * they would stay for ever next to their key. They end as what was set aside does: at
   * ninety days, if that is true on two different days, by a clock that the servers correct.
   */
  private endUnclaimed(): Promise<void> {
    this.endingUnclaimed ??= this.endUnclaimedOnce()
      .catch(() => undefined)
      .finally(() => {
        this.endingUnclaimed = undefined;
      });
    return this.endingUnclaimed;
  }

  private async endUnclaimedOnce(): Promise<void> {
    const { drafts: old } = this.phone;
    if (this.own === undefined || this.keeper === undefined || old === undefined) return;
    const names = await old.files.list("");
    const before = await this.records.unclaimed();
    if (names.length === 0 && Object.keys(before).length === 0) return;
    const pending = await this.records.pending();
    const now = this.keeper.time();
    const day = Math.floor(now / DAY_MS);
    const left: Record<string, Unclaimed> = {};
    // After every wait: a sign-in that enters meanwhile has its folder.
    const known = new Set(["camera", ...[...this.state.signIns, ...this.former.map(({ record }) => record)].flatMap(({ id, formerly = [] }) => [id, ...formerly]), pending?.id ?? ""].map(safe));
    for (const name of names) {
      if (known.has(name)) continue;
      const { since, overdue } = before[name] ?? { since: now, overdue: 0 };
      const isTooLong = now - since >= MOST_DAYS * DAY_MS;
      const first = isTooLong ? overdue || day : 0;
      if (isTooLong && first !== day && (await old.files.erase(name))) continue;
      left[name] = { since, overdue: first };
    }
    if (JSON.stringify(left) !== JSON.stringify(before)) await this.records.saveUnclaimed(left);
  }

  private async startStores(): Promise<void> {
    // The app was closed before it could be set aside. Not as one that lost its record.
    for (const { record } of this.former) if (record.store !== undefined) await this.keeper?.leave(record.store, "enteredAgain");
    await this.keeper?.start();
  }

  /**
   * Orders that were written down and not finished, as when the power went. The record may
   * not know of them: the order is what counts.
   */
  private async endOrders(orders: readonly Order[]): Promise<void> {
    for (const order of orders) {
      const item = this.state.signIns.find(({ store }) => store !== undefined && order.stores.includes(store));
      if (order.reason === "removed" && item !== undefined) await this.remove(item.id);
      else if (item !== undefined) await this.end(item.id, { reason: item.ended?.reason ?? "unknown", wipe: true });
      // It goes when no record is left that could bring anything back.
      const left = item === undefined ? undefined : this.find(item.id);
      if (left === undefined || left.ended?.erased === true) await this.limited(this.keeper?.finish(order) ?? Promise.resolve(), undefined);
    }
  }

  /** Keys that belong to nobody: a sign-in that never finished, a phone restored from another. */
  private async sweep(): Promise<void> {
    try {
      const pending = await this.records.pending();
      const waiting = pending !== undefined && this.now() - pending.startedAt < PENDING_MS;
      if (pending !== undefined && !waiting) await this.records.erasePending();
      const wanted = new Set([...this.state.signIns, ...this.former.map(({ record }) => record)].map(({ id }) => id));
      if (waiting) wanted.add(pending.id);
      for (const name of await this.phone.keys.names()) {
        if (!wanted.has(name)) await this.phone.keys.erase(name);
      }
    } catch {
      // Tidying up. The next start tries again.
    }
  }

  private now(): number {
    return (this.phone.now ?? Date.now)();
  }

  private get transport(): SignInTransport {
    const { fetchImpl, crypto, pauseImpl } = this.phone;
    return { fetchImpl, crypto, now: () => this.now(), ...(pauseImpl === undefined ? {} : { pauseImpl }) };
  }

  /** Only the domain leaves the phone (discovery.ts). */
  async discover(address: string, signal: AbortSignal): Promise<Found> {
    const { fetchImpl, resolveSrv, isOnline } = this.phone;
    const insecure = new Set<string>();
    const found = await discoverMuu(address, {
      fetchImpl: (input, init) =>
        fetchImpl(input, init).catch((error: unknown) => {
          if (isInsecure(error)) insecure.add(new URL(addressOf(input)).host);
          throw error;
        }),
      signal,
      ...(resolveSrv === undefined ? {} : { resolveSrv }),
      ...(isOnline === undefined ? {} : { isOnline }),
    });
    // Only for a host somebody named. Half the names we guess at belong to a
    // web server with somebody else's certificate, and mean nothing.
    return found.status === "unreachable" && found.host !== undefined && insecure.has(found.host)
      ? { status: "insecure", domain: found.domain, host: found.host }
      : found;
  }

  /**
   * Opens the server's page and turns the answer into a session. Call it only
   * from a tap, on a button that showed the host.
   */
  async signIn(server: MuuServer, address: string): Promise<SignInOutcome> {
    if (this.busy) return { kind: "closed" };
    this.busy = true;
    const { app, crypto, keys } = this.phone;
    const id = crypto.random(12);
    try {
      const previous = await this.records.pending();
      if (previous !== undefined) await keys.erase(previous.id);
      let client = await this.records.client(server.host);
      if (client === undefined) {
        client = await registerClient(server, app, this.transport);
        await this.records.saveClient(server.host, client);
      }
      const key = await keys.create(id);
      const { url, pending } = beginSignIn(server, client, app, key, crypto, address);
      await this.records.savePending({ id, address, startedAt: this.now(), request: pending });
      const back = await this.openPage(url, pending.redirectUri);
      if (back === undefined) {
        // A server that lost its key shows its page an error for our
        // registration, which looks like this from here: the next try makes a
        // new one.
        await this.records.forgetClient(server.host);
        await this.abandon(id);
        return { kind: "closed" };
      }
      return await this.finish(back);
    } catch (error) {
      await this.abandon(id);
      return { kind: "failed", problem: problemOf(error) };
    } finally {
      this.busy = false;
    }
  }

  private openPage(url: string, redirectUri: string): Promise<string | undefined> {
    return new Promise<string | undefined>((resolve, reject) => {
      const again = (): void => {
        this.phone.openPage(url, redirectUri).then(resolve, reject);
      };
      this.opened = { settle: resolve, again };
      again();
    }).finally(() => {
      this.opened = undefined;
    });
  }

  /**
   * The page did not come up, and the system does not always say so. The same
   * page again: its address is good until somebody signs in with it.
   */
  openAgain(): void {
    this.opened?.again();
  }

  /** The person gave up waiting for the page. */
  cancel(): void {
    this.opened?.settle(undefined);
  }

  /**
   * An address the system opened the app with. Undefined when it is not an
   * answer to a sign-in of ours. This is how one goes on after the system
   * closed the app behind the browser.
   */
  async resume(url: string): Promise<SignInOutcome | undefined> {
    if (this.opened !== undefined) {
      this.opened.settle(url);
      return undefined;
    }
    // The system may deliver the same address twice, at the same time.
    if (this.busy) return undefined;
    this.busy = true;
    let id: string | undefined;
    try {
      const pending = await this.records.pending();
      if (pending === undefined || readCallback(url, pending.request).kind === "notOurs") return undefined;
      ({ id } = pending);
      return await this.finish(url);
    } catch (error) {
      if (id !== undefined) await this.abandon(id);
      return { kind: "failed", problem: problemOf(error) };
    } finally {
      this.busy = false;
    }
  }

  private async finish(url: string): Promise<SignInOutcome> {
    const pending = await this.records.pending();
    if (pending === undefined) return { kind: "closed" };
    const { id, request } = pending;
    const { server, client } = request;
    const answer = readCallback(url, request);
    if (answer.kind === "notOurs") {
      await this.abandon(id);
      return { kind: "failed", problem: { code: "not_ours" } };
    }
    // Spent from here on, whatever happens: a code is never tried twice.
    await this.records.erasePending();
    if (answer.kind === "refused") {
      await this.abandon(id);
      return answer.error.code === "access_denied"
        ? { kind: "closed" }
        : { kind: "failed", problem: problemOf(answer.error) };
    }
    const key = await this.phone.keys.open(id);
    if (key === undefined) return { kind: "failed", problem: { code: "key_lost" } };
    const granted = await exchangeCode(request, answer.code, key, this.transport).catch(async (error: unknown) => {
      if (error instanceof SignInError && error.code === "client_unknown") {
        await this.records.forgetClient(server.host);
      }
      throw error;
    });

    // The same person at the same server: this is them entering again.
    const same = this.state.signIns.find(
      (item) => item.server.issuer === server.issuer && item.login.toLowerCase() === granted.login.toLowerCase(),
    );
    // What they were writing when the session ended is still theirs, unless the
    // server said to erase it. Before the old sign-in leaves the list.
    const inherited = same === undefined ? undefined : await this.inherit(same, id).catch((error: unknown) => this.giveBack(same, error));
    const item: SignInRecord = {
      id,
      server,
      client,
      login: granted.login || pending.address,
      accounts: same?.accounts.map((account) => rekey(account, id)) ?? [],
      ...inherited?.record,
    };
    try {
      await this.records.add(item, granted, same?.id);
    } catch (error) {
      if (same !== undefined) await this.giveBack(same, error);
      throw error;
    }
    this.publish(
      same === undefined
        ? [...this.state.signIns, item]
        : this.state.signIns.map((other) => (other.id === same.id ? item : other)),
    );
    if (same !== undefined) {
      // One that is still to be asked keeps what it is asked with.
      if (inherited?.isOver === true) {
        await this.leaveBehind(same);
        await this.erase(same.id, true);
        void this.sayGoodbye();
      } else if (same.store !== undefined) {
        await this.limited(this.keeper?.leave(same.store, "enteredAgain") ?? Promise.resolve(), undefined);
      }
    }
    await this.limited(this.keeper?.entered(id) ?? Promise.resolve(), undefined);
    return { kind: "done", id };
  }

  /**
   * What a new sign-in takes from the one of the same person before it (§6.4 of the spec).
   * The old session is asked first: an order that the phone had not heard is not undone by
   * entering again.
   */
  private async inherit(same: SignInRecord, id: string): Promise<{ readonly record: Partial<SignInRecord>; readonly isOver: boolean }> {
    const { own, keeper } = this;
    if (own === undefined || keeper === undefined) {
      if (same.ended?.wipe !== true) await this.phone.drafts?.adopt(same.id, id).catch(() => undefined);
      return { record: {}, isOver: true };
    }
    const verdict = same.ended?.wipe === true ? "wipe" : await this.limited(this.question(same), "silent", ASK_OLD_MS);
    if (verdict === "wipe") {
      await this.end(same.id, { reason: same.ended?.reason ?? "unknown", wipe: true });
      const erased = this.find(same.id)?.ended?.erased === true;
      if (!erased) await this.addFormer({ record: same, verdict });
      return { record: {}, isOver: erased };
    }
    const formerly = [...(same.formerly ?? []), same.id];
    // With what was being typed on the disk, and nothing of it open.
    const isFree = await this.limited(keeper.release(same.id, verdict !== "unknown").catch(() => false), false);
    if (verdict === "silent" || !isFree) {
      await this.addFormer({ record: same, ...(verdict === "silent" ? {} : { verdict: verdict === "unknown" ? verdict : "answered" }) });
      return { record: {}, isOver: false };
    }
    return {
      record: {
        ...(same.store === undefined ? {} : { store: same.store, validAt: this.now() }),
        formerly,
        ...(same.again === true ? { again: true } : {}),
        ...(verdict === "unknown" || (same.asDrafts ?? []).length > 0 ? { asDrafts: verdict === "unknown" ? same.accounts.map(({ ref }) => ref.accountId) : (same.asDrafts ?? []) } : {}),
      },
      isOver: true,
    };
  }

  /** Entering again failed: the sign-in there was goes on, with its store, and nobody asks it for anything. */
  private async giveBack({ id }: SignInRecord, error: unknown): Promise<never> {
    this.keeper?.reclaim(id);
    if (this.former.some(({ record }) => record.id === id)) await this.setFormer(this.former.filter(({ record }) => record.id !== id)).catch(() => undefined);
    void this.own?.settled(id);
    throw error;
  }

  private async addFormer(item: FormerRecord): Promise<void> {
    await this.setFormer([...this.former.filter(({ record }) => record.id !== item.record.id), item]);
  }

  private async setFormer(items: readonly FormerRecord[]): Promise<void> {
    await this.records.saveFormer(items);
    this.former = items;
  }

  /** Asks the sessions that did not answer when somebody entered again, until each one does. */
  private askFormer(): Promise<void> {
    this.askingFormer ??= this.askFormerOnce()
      .catch(() => undefined)
      .finally(() => {
        this.askingFormer = undefined;
      });
    return this.askingFormer;
  }

  private async askFormerOnce(): Promise<void> {
    const { keeper, own } = this;
    if (keeper === undefined || own === undefined) return;
    for (const { record, verdict: known } of this.former) {
      let verdict = known;
      if (verdict === undefined) {
        const said = await this.limited(this.question(record), "silent", ASK_OLD_MS);
        if (said === "silent") continue;
        verdict = said === "wipe" || said === "unknown" ? said : "answered";
        await this.addFormer({ record, verdict });
      }
      if (verdict === "wipe") {
        const erasure = await keeper.order(ownerOf(record), "wipe");
        const gone = await keeper.carryOut(erasure);
        const sealed = await Promise.all([record.id, ...(record.formerly ?? [])].map((id) => this.phone.drafts?.erase(id) ?? Promise.resolve(true)));
        if (!gone || sealed.includes(false) || !(await this.erase(record.id, true))) continue;
        await keeper.finish(erasure);
        await this.setFormer(this.former.filter((one) => one.record.id !== record.id));
        await own.lookApart();
        continue;
      }
      const next = this.state.signIns.find(({ server, login, ended }) => ended === undefined && server.issuer === record.server.issuer && login.toLowerCase() === record.login.toLowerCase());
      if (next !== undefined && !(next.formerly ?? []).includes(record.id)) {
        await this.change(next.id, { formerly: [...(next.formerly ?? []), ...(record.formerly ?? []), record.id], again: true }, true);
      }
      await this.leaveBehind(record);
      if (!(await this.erase(record.id, true))) continue;
      void this.sayGoodbye();
      if (next !== undefined) await own.settled(next.id);
      // The answer is worth something for as long as there is something it is about.
      if (next !== undefined && !(await keeper.asides()).some(({ store }) => store === record.store)) {
        await this.setFormer(this.former.filter((one) => one.record.id !== record.id));
      }
    }
  }

  /** Leaves nothing of a sign-in that did not happen. */
  private async abandon(id: string): Promise<void> {
    try {
      await this.records.erasePending();
      await this.phone.keys.erase(id);
    } catch {
      // The sweep at the next start takes it.
    }
  }

  /** How the mail store reaches the server of a sign-in. */
  connection(item: SignInRecord, on: Watcher): Connection {
    const { id, server } = item;
    const { fetchImpl, crypto } = this.phone;
    this.watchers.set(id, on);
    let made: Promise<typeof fetch> | undefined;
    const tokens: TokenSource = {
      current: async () => {
        const held = await this.held(id);
        const left = held.expiresAt - this.now();
        if (left <= 0) return (await this.renew(id, held)).accessToken;
        // Only because somebody is using it: this runs with a request in hand,
        // which does not wait. The token it has is good until it expires.
        if (left < EARLY_MS) this.renew(id, held).catch(() => undefined);
        return held.accessToken;
      },
      renew: async (refused) => {
        const held = await this.held(id);
        // Another request got here first.
        if (held.accessToken !== refused) return held.accessToken;
        return (await this.renew(id, held)).accessToken;
      },
    };
    const make = async (): Promise<typeof fetch> => {
      const key = await this.key(id);
      return deviceFetch({
        issuer: server.issuer,
        key,
        crypto,
        tokens,
        fetchImpl,
        now: () => this.now(),
        onOver: (over) => void this.end(id, over),
        onBlocked: on.blocked,
        onClockSkew: on.clock,
      });
    };
    return {
      signIn: { id, server: server.issuer, status: item.ended === undefined ? "active" : "revoked" },
      known: item.accounts.length > 0 ? item.accounts : [unopened(item)],
      live: true,
      publicFetch: fetchImpl,
      fetchImpl: async (input, init) => {
        made ??= make();
        // One failure to read the key is not a verdict on every later request.
        const signed = await made.catch((error: unknown) => {
          made = undefined;
          throw error;
        });
        const answer = await signed(input, init);
        const date = Date.parse(answer.headers.get("date") ?? "");
        if (!Number.isNaN(date)) this.keeper?.heardDate(id, date);
        return answer;
      },
      onAccounts: (accounts) => void this.remember(id, accounts),
    };
  }

  private lost(id: string): ApiError {
    void this.end(id, { reason: "key_lost", wipe: false });
    return new ApiError("invalid-credentials", "The key of this session is not on this phone.");
  }

  private async key(id: string): Promise<HeldKey> {
    const key = await this.phone.keys.open(id);
    if (key === undefined) throw this.lost(id);
    return key;
  }

  private async held(id: string): Promise<DeviceTokens> {
    const held = this.tokens.get(id) ?? (await this.records.tokens(id));
    if (held === undefined) throw this.lost(id);
    // Not over one that a renewal put there meanwhile.
    if (!this.tokens.has(id)) this.tokens.set(id, held);
    return this.tokens.get(id) ?? held;
  }

  /**
   * One at a time for each sign-in, in the whole app: everybody waits for the
   * same one. A renewal is one series of attempts, each after the one before
   * failed, so no late answer can come after a newer one.
   */
  private renew(id: string, held: DeviceTokens): Promise<DeviceTokens> {
    const running = this.renewals.get(id);
    if (running !== undefined) return running;
    // Somebody may have finished one between reading the token and getting here.
    if (this.leaving.has(id)) return Promise.reject(new ApiError("invalid-credentials", "The session is being erased."));
    const latest = this.tokens.get(id);
    if (latest !== undefined && latest !== held) return Promise.resolve(latest);
    const renewal = this.renewOnce(id, held).finally(() => this.renewals.delete(id));
    this.renewals.set(id, renewal);
    return renewal;
  }

  private async renewOnce(id: string, held: DeviceTokens): Promise<DeviceTokens> {
    const item = this.find(id);
    if (item === undefined) throw new ApiError("invalid-credentials", "The account is not on this phone any more.");
    const key = await this.key(id);
    let next: DeviceTokens;
    try {
      next = await refreshSession(item.server, item.client, held, key, this.transport);
    } catch (error) {
      if (!(error instanceof SignInError) || error.code !== "client_unknown") throw this.verdict(id, error);
      try {
        // The server changed its master key. The same metadata, registered
        // again, opens the same session.
        const client = await registerClient(item.server, this.phone.app, this.transport);
        await this.records.saveClient(item.server.host, client);
        await this.change(id, { client });
        next = await refreshSession(item.server, client, held, key, this.transport);
      } catch (again) {
        throw this.verdict(id, again);
      }
    }
    // An order came meanwhile, and did not wait for this.
    if (this.leaving.has(id)) throw new ApiError("invalid-credentials", "The session is being erased.");
    // On the phone before it is used for anything. If that fails, this answer is
    // dropped and the next renewal gets the same one again.
    await this.records.saveTokens(id, next);
    this.tokens.set(id, next);
    return next;
  }

  /**
   * What an answer to a renewal means. Only `invalid_grant` ends a session, and
   * not even that when it is the mailbox that cannot be used. No answer, a busy
   * server or a proof it did not take end nothing.
   */
  private verdict(id: string, error: unknown): Error {
    if (!(error instanceof SignInError)) return apiErrorFromThrown(error);
    const { code, reason, wipe } = error;
    // The key is not the session's any more, and no other token will change that.
    if (code === "dpop_key_mismatch") return this.lost(id);
    if (error.error === "invalid_grant") {
      if (code === "account_unavailable") {
        this.watchers.get(id)?.blocked(reason ?? "unknown");
        return new ApiError("not-provisioned", error.message, { status: 403 });
      }
      void this.end(id, { reason: reason ?? code, wipe });
      return new ApiError("invalid-credentials", error.message, { status: 401 });
    }
    if (code === "clock_skew") this.watchers.get(id)?.clock();
    return new ApiError("server-error", error.message, { status: 400 });
  }

  /**
   * A phone that was signed out without an order to erase goes on asking if one
   * came later (contract §8): somebody who loses a phone changes the password
   * first, and that alone ends the session. At every start, and once an hour.
   */
  async askAboutEnded(): Promise<void> {
    if (this.former.length > 0) void this.askFormer();
    void this.endUnclaimed();
    const waiting = this.state.signIns.filter(
      ({ id, ended }) =>
        ended !== undefined &&
        !ended.wipe &&
        ended.forgotten !== true &&
        this.now() - (this.asked.get(id) ?? -Infinity) >= ASK_AGAIN_MS,
    );
    await Promise.all(waiting.map((item) => this.askAbout(item)));
  }

  private async askAbout(item: SignInRecord): Promise<void> {
    const { id } = item;
    this.asked.set(id, this.now());
    let reason = "unknown";
    const verdict = await this.question(item, (said) => {
      reason = said;
    });
    if (verdict === "wipe") await this.end(id, { reason, wipe: true });
    const { ended } = this.find(id) ?? {};
    if (verdict === "unknown" && ended !== undefined) await this.change(id, { ended: { ...ended, forgotten: true } });
  }

  /**
   * Whether a session is still open, and if it is not, whether there is an order to erase:
   * with the last access token, and once with the refresh token. `unknown`: the server does
   * not know it any more, or there is nothing to ask with.
   */
  private async question(item: SignInRecord, onReason?: (reason: string) => void): Promise<Verdict> {
    const { id, server } = item;
    await this.renewals.get(id)?.catch(() => undefined);
    let key: HeldKey | undefined;
    let held: DeviceTokens | undefined;
    try {
      [key, held] = await Promise.all([this.phone.keys.open(id), this.records.tokens(id)]);
    } catch {
      return "silent";
    }
    if (key === undefined || held === undefined) return "unknown";
    const tokens = held;
    const signer = key;
    let verdict: Verdict = "silent";
    const say = ({ reason, wipe }: SessionOver): void => {
      onReason?.(reason);
      verdict = wipe ? "wipe" : "over";
    };
    const ask = deviceFetch({
      issuer: server.issuer,
      key: signer,
      crypto: this.phone.crypto,
      fetchImpl: this.phone.fetchImpl,
      now: () => this.now(),
      onOver: say,
      onAccepted: () => {
        verdict = "open";
      },
      onBlocked: () => {
        // The mailbox cannot be used, and the session is good.
        verdict = "open";
      },
      tokens: {
        current: () => Promise.resolve(tokens.accessToken),
        renew: async () => {
          try {
            const next = await refreshSession(server, item.client, tokens, signer, this.transport);
            verdict = "open";
            if (!this.leaving.has(id)) {
              await this.records.saveTokens(id, next);
              if (this.tokens.has(id)) this.tokens.set(id, next);
            }
          } catch (error) {
            if (error instanceof SignInError && error.error === "invalid_grant") {
              if (error.code === "account_unavailable") verdict = "open";
              else say({ reason: error.reason ?? error.code, wipe: error.wipe });
              if (error.code === "token_invalid" && !error.wipe) verdict = "unknown";
            }
          }
          // Whatever it said, this was only a question.
          throw new ApiError("invalid-credentials", "The session had ended.");
        },
      },
    });
    // The refusal is the answer.
    await ask(server.jmapSessionUrl).catch(() => undefined);
    return verdict;
  }

  /**
   * A notice said that a session is over, which proves nothing: its server is asked, by renewing
   * it as always. `silent`: nobody answered. What an answer means for the session is done apart.
   */
  async check(id: string): Promise<"open" | "over" | "silent"> {
    const item = this.find(id);
    if (item === undefined || item.ended !== undefined) return "over";
    try {
      await this.renew(id, await this.held(id));
      return "open";
    } catch (error) {
      // A mailbox that cannot be used is no end of its session.
      if (!(error instanceof ApiError)) return "silent";
      return error.kind === "invalid-credentials" ? "over" : error.kind === "not-provisioned" ? "open" : "silent";
    }
  }

  /** `strict`: rejects, and changes nothing, when it cannot be stored. */
  private async change(id: string, change: Partial<SignInRecord>, strict = false): Promise<void> {
    const item = this.find(id);
    if (item === undefined) return;
    if (strict) await this.records.save({ ...item, ...change });
    // Something else may have changed meanwhile.
    const next = { ...(this.find(id) ?? item), ...change };
    this.replace(next);
    await this.records.save(next).catch(() => undefined);
  }

  /** Keeps names, colours and addresses, to draw the account at once next time. */
  private async remember(id: string, accounts: readonly Account[]): Promise<void> {
    void this.keeper?.listed(id, accounts.map(({ ref, address }) => ({ id: ref.accountId, address })));
    const item = this.find(id);
    if (item === undefined || JSON.stringify(item.accounts) === JSON.stringify(accounts)) return;
    await this.change(id, { accounts });
  }

  /**
   * A session is over. Nothing on the phone goes unless the server said to
   * erase, and the state says `erased` only after looking.
   */
  async end(id: string, over: SessionOver): Promise<void> {
    const item = this.find(id);
    if (item === undefined || (item.ended !== undefined && (item.ended.erased || !over.wipe))) return;
    const once = `${id} ${over.wipe}`;
    if (this.ending.has(once)) return;
    this.ending.add(once);
    try {
      await this.endOnce(id, over);
    } finally {
      this.ending.delete(once);
    }
  }

  private async endOnce(id: string, over: SessionOver): Promise<void> {
    const publish = (ended: Ended): Promise<void> => this.change(id, { ended });
    if (!over.wipe) {
      const closed = this.keeper?.ended(id) ?? Promise.resolve();
      await publish({ reason: over.reason, wipe: false, erased: false });
      // Its server sends no more to it, and what is on the screen is not to be read.
      void this.pusher?.erase(id);
      await this.limited(closed, undefined);
      void this.own?.lookApart();
      return;
    }
    const isDone = await this.carryOut(id, "wipe", () => publish({ reason: over.reason, wipe: true, erased: false }));
    if (isDone) {
      const told = this.change(id, { ended: { reason: over.reason, wipe: true, erased: true } }, true);
      // Without the record saying so, the order stays: it is what the next start would know it by.
      if (await this.limited(told.then(() => true, () => false), false)) await isDone();
      void this.own?.lookApart();
    }
  }

  /**
   * Does what an order says. The stores go first, since from there on nothing can be read;
   * but what is outside of them does not wait for a Keystore or a disk that may never
   * answer. Resolves to what is left to do once the record says it, or to undefined when
   * something stays: the next start finishes, from the record or from the order.
   */
  private async carryOut(id: string, reason: OrderReason, tell: () => Promise<void>): Promise<(() => Promise<void>) | undefined> {
    this.leaving.add(id);
    const item = this.find(id);
    const until = this.now() + LIMIT_MS;
    const { keeper } = this;
    let erasure: Erasure | undefined;
    const written = item === undefined || keeper === undefined ? Promise.resolve() : keeper.order(ownerOf(item), reason).then((one) => {
      erasure = one;
    });
    this.pusher?.hush(id);
    // On the disk before anything else says it: a power cut must not leave a key gone and a record as it was.
    await this.limited(written.catch(() => undefined), undefined, LIMIT_MS - TELL_MS);
    // What is in memory says it at once. The vault is the Keystore too, and may never answer.
    await this.limited(tell().catch(() => undefined), undefined, TELL_MS);
    const mail = written.then(() => (erasure === undefined || keeper === undefined ? true : keeper.carryOut(erasure))).catch(() => false);
    const isMailGone = await this.limited(mail, false, Math.max(0, until - this.now()));
    const areSecretsGone = await this.eraseSecrets(id);
    if (!isMailGone || !areSecretsGone) return undefined;
    return async () => {
      if (erasure !== undefined) await this.limited(keeper?.finish(erasure) ?? Promise.resolve(), undefined);
    };
  }

  /** `isWritingKept`: what somebody was writing belongs to their new sign-in. */
  private async eraseSecrets(id: string, isWritingKept = false): Promise<boolean> {
    this.leaving.add(id);
    try {
      this.tokens.delete(id);
      const item = this.find(id);
      const former = isWritingKept || item === undefined ? [] : this.former.filter(({ record }) => isSamePerson(record, item));
      const ids = [id, ...former.map(({ record }) => record.id)];
      // At the same time: one that does not answer holds up none of the others.
      const erased = await this.limited(
        Promise.all([
          ...ids.flatMap((one) => [this.phone.keys.erase(one), this.records.eraseTokens(one), this.phone.files?.erase(safe(one))]),
          // Before anything else of it can be shown. What was done from a notice goes with it.
          ...ids.map((one) => this.pusher?.erase(one)),
          ...(isWritingKept ? [] : [this.own?.erase(id) ?? this.phone.drafts?.erase(id), ...former.map(({ record }) => this.phone.drafts?.erase(record.id))]),
        ]),
        [false],
      );
      if (erased.includes(false)) return false;
      const look = async (): Promise<boolean> => {
        if (former.length > 0) await this.setFormer(this.former.filter((one) => !former.includes(one)));
        return !(await this.phone.keys.names()).includes(id) && !(await this.records.remains(id)).tokens;
      };
      return await this.limited(look(), false);
    } catch {
      return false;
    }
  }

  /** Erases everything of a sign-in and checks. True when nothing is left. */
  private async erase(id: string, isWritingKept = false): Promise<boolean> {
    try {
      const gone = await this.eraseSecrets(id, isWritingKept);
      // Last: until here it is what brings the next start back to this.
      const look = async (): Promise<boolean> => {
        await this.records.remove(id);
        return !(await this.records.remains(id)).record;
      };
      return gone && (await this.limited(look(), false));
    } catch {
      return false;
    }
  }

  /**
   * "Remove from this phone". True when nothing is left here. The server is told
   * as soon as it can be, now or another day.
   */
  async remove(id: string): Promise<boolean> {
    const item = this.find(id);
    if (item === undefined) return true;
    const isDone = await this.carryOut(id, "removed", async () => {
      const told = this.change(id, { ended: { reason: REMOVED, wipe: true, erased: false } });
      await this.leaveBehind(item);
      await told;
    });
    const gone = isDone !== undefined && (await this.erase(id));
    if (gone) {
      await isDone();
      this.watchers.delete(id);
      this.publish(this.state.signIns.filter((other) => other.id !== id));
    }
    void this.sayGoodbye();
    void this.own?.lookApart();
    return gone;
  }

  /** Writes down what is needed to tell the server, before erasing the rest. */
  private async leaveBehind({ id, server, client }: SignInRecord): Promise<void> {
    if (server.revocationEndpoint === undefined) return;
    const held = await this.records.tokens(id).catch(() => undefined);
    if (held?.refreshToken === undefined) return;
    const item: Farewell = { server, client, refreshToken: held.refreshToken };
    await this.records.saveFarewells([...(await this.records.farewells()), item]);
  }

  /**
   * Tells the servers of the sessions that were left here, until each one says
   * yes. It runs at every start, and when the app has a reason to think there is
   * a network again.
   */
  sayGoodbye(): Promise<void> {
    this.farewell ??= this.sayGoodbyeOnce().finally(() => {
      this.farewell = undefined;
    });
    return this.farewell;
  }

  private async sayGoodbyeOnce(): Promise<void> {
    try {
      for (const item of await this.records.farewells()) {
        if (!(await revokeSession(item.server, item.client, item.refreshToken, this.transport))) continue;
        const left = await this.records.farewells();
        await this.records.saveFarewells(left.filter(({ refreshToken }) => refreshToken !== item.refreshToken));
      }
    } catch {
      // The vault did not answer. Next time.
    }
  }
}

const isSamePerson = (one: SignInRecord, other: SignInRecord): boolean =>
  one.server.issuer === other.server.issuer && one.login.toLowerCase() === other.login.toLowerCase();

const ownerOf = ({ id, store, server, login, validAt, ended, accounts, damaged }: SignInRecord): Owner => ({
  id,
  store,
  server: server.issuer,
  address: login,
  validAt,
  damaged,
  ended: ended !== undefined,
  accounts: accounts.map(({ ref, address }) => ({ id: ref.accountId, address })),
  canHear: ended === undefined || (ended.forgotten !== true && !ended.erased),
});

/** Told what keeps a mailbox from being used though its session is good. */
export interface Watcher {
  readonly blocked: (code: string) => void;
  readonly clock: () => void;
}

function rekey(account: Account, signInId: string): Account {
  const ref = { ...account.ref, signInId };
  return { ...account, ref, key: accountKey(ref) };
}

/** An account nobody has opened yet: the address, without a name or a colour. */
function unopened({ id, server, login }: SignInRecord): Account {
  const ref = { server: server.issuer, signInId: id, accountId: "" };
  return {
    key: accountKey(ref),
    ref,
    name: login,
    address: login,
    ownAddresses: [login],
    isPersonal: true,
    readOnly: false,
    brand: { primary: MUU_DEFAULT_BRANDING.colors.primary },
  };
}

/** Certificates have no error of their own in a fetch: only the system's words tell. */
const TLS = /certif|cert path|trust anchor|ssl|tls|handshake|hostname .* not verified|chain validation/i;

export function isInsecure(error: unknown): boolean {
  for (let at = error, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth += 1) {
    if (TLS.test(at.message)) return true;
  }
  return false;
}

export function problemOf(error: unknown): SignInProblem {
  if (error instanceof SignInError) return { code: error.code, reason: error.reason };
  if (isInsecure(error)) return { code: INSECURE };
  const { kind } = apiErrorFromThrown(error);
  switch (kind) {
    case "network":
      return { code: OFFLINE };
    case "rate-limited":
    case "server-error":
      return { code: BUSY };
    default: {
      const { code } = error as { readonly code?: unknown };
      return { code: code === NO_BROWSER || code === NOT_OPENED ? code : "unknown" };
    }
  }
}
