import { ApiError, apiErrorFromThrown } from "@muu/core/api/errors";
import { MUU_DEFAULT_BRANDING } from "@muu/core/branding/branding";
import {
  beginSignIn,
  exchangeCode,
  readCallback,
  registerClient,
  revokeSession,
  SignInError,
  type AppIdentity,
  type SignInTransport,
} from "@muu/core/signin/authorization";
import {
  deviceFetch,
  EXPIRED_HERE,
  type SessionOver,
  type TokenSource,
} from "@muu/core/signin/deviceFetch";
import { discoverMuu, type DiscoveryResult, type MuuServer, type SrvResolver } from "@muu/core/signin/discovery";
import type { DeviceCrypto } from "@muu/core/signin/proof";
import type { Pause } from "@muu/core/api/patience";

import type { HeldKey, KeyRing } from "../device/keys";
import type { Vault } from "../device/vault";
import { accountKey, type Account } from "../state/accounts";
import type { Connection } from "../state/mailStore";
import { Records, type Ended, type SignInRecord } from "./records";

/** The parts of the phone a sign-in needs. Tests bring their own. */
export interface Phone {
  readonly app: AppIdentity;
  readonly fetchImpl: typeof fetch;
  readonly crypto: DeviceCrypto;
  readonly keys: KeyRing;
  readonly vault: Vault;
  /** The system's browser sheet. Resolves to the address it came back with, or undefined when it was closed. */
  readonly openPage: (url: string, redirectUri: string) => Promise<string | undefined>;
  readonly resolveSrv?: SrvResolver;
  readonly isOnline?: () => Promise<boolean>;
  readonly pauseImpl?: Pause;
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

/**
 * How a token is renewed. The one piece that waits for refresh tokens (slice S4
 * of docs/specs/L2-device-sessions.md): until then nothing can be, a session
 * lasts an hour, and the person enters again.
 *
 * What replaces it must save the new tokens BEFORE returning the new access
 * token, run one renewal at a time per sign-in, and give up a token only when
 * the server says it is no good (§5.20-1).
 */
export type Renewal = (record: SignInRecord, refused: string) => Promise<string | undefined>;
export const noRenewal: Renewal = () => Promise.resolve(undefined);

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
  private opened: { readonly state: string; readonly resolve: (url: string) => void } | undefined;

  constructor(
    private readonly phone: Phone,
    private readonly renewal: Renewal = noRenewal,
  ) {
    this.records = new Records(phone.vault);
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
    const signIns = await this.records.load();
    this.publish(signIns);
    for (const item of signIns) {
      if (item.ended?.wipe === true && !item.ended.erased) await this.end(item.id, item.ended);
    }
    await this.sweep();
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
          if (isInsecure(error)) insecure.add(new URL(String(input)).host);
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
      const back = await this.openPage(url, pending.redirectUri, pending.state);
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

  private openPage(url: string, redirectUri: string, state: string): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      this.opened = { state, resolve };
      this.phone.openPage(url, redirectUri).then(resolve, reject);
    }).finally(() => {
      this.opened = undefined;
    }) as Promise<string | undefined>;
  }

  /**
   * An address the system opened the app with. Undefined when it is not an
   * answer to a sign-in of ours. This is how one goes on after the system
   * closed the app behind the browser.
   */
  async resume(url: string): Promise<SignInOutcome | undefined> {
    if (this.opened !== undefined) {
      this.opened.resolve(url);
      return undefined;
    }
    if (this.busy) return undefined;
    const pending = await this.records.pending();
    if (pending === undefined || readCallback(url, pending.request).kind === "notOurs") return undefined;
    this.busy = true;
    try {
      return await this.finish(url);
    } catch (error) {
      await this.abandon(pending.id);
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
    await this.records.add(item, granted, same?.id);
    this.publish(
      same === undefined
        ? [...this.state.signIns, item]
        : this.state.signIns.map((other) => (other === same ? item : other)),
    );
    if (same !== undefined) await this.erase(same.id);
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
  connection(item: SignInRecord, on: { readonly blocked: (code: string) => void; readonly clock: () => void }): Connection {
    const { id, server } = item;
    const { fetchImpl, crypto, keys } = this.phone;
    let made: Promise<typeof fetch> | undefined;
    let token: Promise<string> | undefined; // secret-guard:allow
    const lost = (): ApiError => {
      void this.end(id, { reason: "key_lost", wipe: false });
      return new ApiError("invalid-credentials", "The key of this session is not on this phone.");
    };
    const tokens: TokenSource = {
      current: () =>
        (token ??= this.records.tokens(id).then((held) => {
          if (held === undefined) throw lost();
          return held.accessToken;
        })),
      renew: async (refused) => {
        const next = await this.renewal(item, refused);
        if (next !== undefined) token = Promise.resolve(next);
        return next;
      },
    };
    const make = async (): Promise<typeof fetch> => {
      const key: HeldKey | undefined = await keys.open(id);
      if (key === undefined) throw lost();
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
        return signed(input, init);
      },
      onAccounts: (accounts) => void this.remember(id, accounts),
    };
  }

  /** Keeps names, colours and addresses, to draw the account at once next time. */
  private async remember(id: string, accounts: readonly Account[]): Promise<void> {
    const item = this.find(id);
    if (item === undefined || JSON.stringify(item.accounts) === JSON.stringify(accounts)) return;
    const next = { ...item, accounts };
    this.replace(next);
    await this.records.save(next).catch(() => undefined);
  }

  /**
   * A session is over. What opened it goes in any case, because it opens nothing
   * any more; the mail goes only when the server said so, and the state says
   * `erased` only after looking.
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
    const publish = async (ended: Ended): Promise<void> => {
      const current = this.find(id);
      if (current === undefined) return;
      const next = { ...current, ended };
      this.replace(next);
      await this.records.save(next).catch(() => undefined);
    };
    await publish({ reason: over.reason, wipe: over.wipe, erased: false });
    const gone = await this.eraseSecrets(id);
    if (over.wipe && gone) await publish({ reason: over.reason, wipe: over.wipe, erased: true });
  }

  private async eraseSecrets(id: string): Promise<boolean> {
    try {
      await this.phone.keys.erase(id);
      await this.records.eraseTokens(id);
      return !(await this.phone.keys.names()).includes(id) && !(await this.records.remains(id)).tokens;
    } catch {
      return false;
    }
  }

  /** Erases everything of a sign-in and checks. True when nothing is left. */
  private async erase(id: string): Promise<boolean> {
    try {
      await this.records.remove(id);
      const gone = await this.eraseSecrets(id);
      return gone && !(await this.records.remains(id)).record;
    } catch {
      return false;
    }
  }

  /**
   * "Remove from this phone". The server is told first, while there is something
   * to tell it with; it need not answer. True when nothing is left here.
   */
  async remove(id: string): Promise<boolean> {
    const item = this.find(id);
    if (item === undefined) return true;
    if (item.ended === undefined) {
      const held = await this.records.tokens(id).catch(() => undefined);
      if (held?.refreshToken !== undefined) {
        // Once, without waiting for a busy server: the person is.
        const transport = { ...this.transport, pauseImpl: () => Promise.reject(new Error("not now")) };
        await revokeSession(item.server, item.client, held.refreshToken, transport);
      }
    }
    const gone = await this.erase(id);
    if (gone) this.publish(this.state.signIns.filter((other) => other.id !== id));
    return gone;
  }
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
    default:
      return { code: (error as { readonly code?: unknown }).code === NO_BROWSER ? NO_BROWSER : "unknown" };
  }
}

export { EXPIRED_HERE };
