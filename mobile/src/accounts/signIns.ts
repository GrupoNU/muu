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

import type { DraftFiles } from "../compose/draftFiles";
import type { HeldKey, KeyRing } from "../device/keys";
import type { Vault } from "../device/vault";
import { addressOf } from "../net/fetchAdapter";
import { safe, type MailFiles } from "../reader/files";
import { accountKey, type Account } from "../state/accounts";
import type { Connection } from "../state/mailStore";
import { Keeper, type Erasure, type Owner } from "../store/keeper";
import type { OrderReason, Stores } from "../store/stores";
import { Records, type Ended, type Farewell, type SignInRecord } from "./records";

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
  readonly drafts?: Pick<DraftFiles, "erase" | "adopt"> | undefined;
  /** The folders and the keys of the mail that is kept. */
  readonly stores?: Stores | undefined;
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
  private readonly asked = new Map<string, number>();
  /** What becomes of the mail that is kept, and of what somebody was writing. */
  readonly keeper: Keeper | undefined;

  constructor(private readonly phone: Phone) {
    this.records = new Records(phone.vault);
    this.keeper =
      phone.stores === undefined
        ? undefined
        : new Keeper({
            stores: phone.stores,
            random: () => phone.crypto.random(12),
            now: () => this.now(),
            owners: () => this.state.signIns.map(ownerOf),
            remember: (id, change) => this.change(id, change, true),
          });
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
        await this.erase(item.id);
      }
      await this.records.erasePending();
      signIns = [];
    }
    this.publish(signIns);
    await this.endOrders();
    for (const item of this.state.signIns) {
      if (item.ended?.wipe === true && !item.ended.erased) await this.end(item.id, item.ended);
    }
    await this.sweep();
    // Now that it is known who is here.
    await this.keeper?.start();
    void this.sayGoodbye();
    void this.askAboutEnded();
  }

  /**
   * Orders that were written down and not finished, as when the power went. The record may
   * not know of them: the order is what counts.
   */
  private async endOrders(): Promise<void> {
    for (const order of (await this.keeper?.orders().catch(() => [])) ?? []) {
      const item = this.state.signIns.find(({ store }) => store !== undefined && order.stores.includes(store));
      if (order.reason === "removed" && item !== undefined) await this.remove(item.id);
      else if (item !== undefined) await this.end(item.id, { reason: item.ended?.reason ?? "unknown", wipe: true });
      // It goes when no record is left that could bring anything back.
      const left = item === undefined ? undefined : this.find(item.id);
      if (left === undefined || left.ended?.erased === true) await this.keeper?.finish(order);
    }
  }

  /** Keys that belong to nobody: a sign-in that never finished, a phone restored from another. */
  private async sweep(): Promise<void> {
    try {
      const pending = await this.records.pending();
      const waiting = pending !== undefined && this.now() - pending.startedAt < PENDING_MS;
      if (pending !== undefined && !waiting) await this.records.erasePending();
      const wanted = new Set(this.state.signIns.map(({ id }) => id));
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
    const item: SignInRecord = {
      id,
      server,
      client,
      login: granted.login || pending.address,
      accounts: same?.accounts.map((account) => rekey(account, id)) ?? [],
    };
    // What they were writing when the session ended is still theirs, unless the
    // server said to erase it. Before the old sign-in leaves the list: what belongs
    // to one that is not there is erased on starting.
    if (same !== undefined && same.ended?.wipe !== true) await this.phone.drafts?.adopt(same.id, id).catch(() => undefined);
    await this.records.add(item, granted, same?.id);
    this.publish(
      same === undefined
        ? [...this.state.signIns, item]
        : this.state.signIns.map((other) => (other === same ? item : other)),
    );
    if (same !== undefined) {
      await this.leaveBehind(same);
      await this.erase(same.id);
      // What it kept is not erased because somebody entered again: nobody ordered it.
      if (same.store !== undefined) await this.keeper?.leave(same.store, "enteredAgain");
      void this.sayGoodbye();
    }
    await this.keeper?.entered(id);
    return { kind: "done", id };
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
    const { id, server } = item;
    this.asked.set(id, this.now());
    const [key, held] = await Promise.all([
      this.phone.keys.open(id).catch(() => undefined),
      this.records.tokens(id).catch(() => undefined),
    ]);
    if (key === undefined || held === undefined) return;
    const obey = async (over: SessionOver): Promise<void> => {
      if (over.wipe) await this.end(id, over);
    };
    const ask = deviceFetch({
      issuer: server.issuer,
      key,
      crypto: this.phone.crypto,
      fetchImpl: this.phone.fetchImpl,
      now: () => this.now(),
      onOver: (over) => void obey(over),
      tokens: {
        current: () => Promise.resolve(held.accessToken),
        renew: async () => {
          try {
            await this.records.saveTokens(id, await refreshSession(server, item.client, held, key, this.transport));
          } catch (error) {
            if (error instanceof SignInError && error.error === "invalid_grant") {
              await obey({ reason: error.reason ?? error.code, wipe: error.wipe });
              const { ended } = this.find(id) ?? {};
              if (error.code === "token_invalid" && ended !== undefined) {
                await this.change(id, { ended: { ...ended, forgotten: true } });
              }
            }
          }
          // Whatever it said, this was only a question.
          throw new ApiError("invalid-credentials", "The session had ended.");
        },
      },
    });
    // The refusal is the answer.
    await ask(server.jmapSessionUrl).catch(() => undefined);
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
    this.keeper?.ended(id);
    const erasure = over.wipe ? await this.order(id, "wipe") : undefined;
    await publish({ reason: over.reason, wipe: over.wipe, erased: false });
    if (over.wipe && (await this.eraseSecrets(id, erasure))) {
      await publish({ reason: over.reason, wipe: over.wipe, erased: true });
      if (erasure !== undefined) await this.keeper?.finish(erasure);
    }
  }

  /** On the disk before anything else says it: a power cut must not leave a key gone and a record as it was. */
  private async order(id: string, reason: OrderReason): Promise<Erasure | undefined> {
    const item = this.find(id);
    return item === undefined ? undefined : this.keeper?.order(ownerOf(item), reason);
  }

  private async eraseSecrets(id: string, erasure?: Erasure): Promise<boolean> {
    try {
      // First the mail and what opens it: whatever fails later, nothing can be read.
      const mail = erasure === undefined || (await this.keeper?.carryOut(erasure)) !== false;
      // A renewal under way would write tokens where they were just erased.
      await this.renewals.get(id)?.catch(() => undefined);
      this.tokens.delete(id);
      await this.phone.keys.erase(id);
      await this.records.eraseTokens(id);
      const erased = await Promise.all([this.phone.files?.erase(safe(id)), this.phone.drafts?.erase(id)]);
      if (erased.includes(false) || !mail) return false;
      return !(await this.phone.keys.names()).includes(id) && !(await this.records.remains(id)).tokens;
    } catch {
      return false;
    }
  }

  /** Erases everything of a sign-in and checks. True when nothing is left. */
  private async erase(id: string, erasure?: Erasure): Promise<boolean> {
    try {
      await this.records.remove(id);
      const gone = await this.eraseSecrets(id, erasure);
      return gone && !(await this.records.remains(id)).record;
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
    const erasure = await this.order(id, "removed");
    await this.renewals.get(id)?.catch(() => undefined);
    await this.leaveBehind(item);
    const gone = await this.erase(id, erasure);
    if (gone) {
      if (erasure !== undefined) await this.keeper?.finish(erasure);
      this.watchers.delete(id);
      this.publish(this.state.signIns.filter((other) => other.id !== id));
    }
    void this.sayGoodbye();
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

const ownerOf = ({ id, store, server, login, validAt, ended }: SignInRecord): Owner => ({
  id,
  store,
  server: server.issuer,
  address: login,
  validAt,
  ended: ended !== undefined,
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
