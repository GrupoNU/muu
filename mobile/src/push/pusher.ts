import type { JmapClient } from "@muu/core/api/jmap";
import { mapsOf, pushOfferOf, PushSubscriptions, type PushOffer, type PushWish } from "@muu/core/push/subscription";
import { Relay, type Registration } from "@muu/core/push/relay";
import type { Mailbox } from "@muu/core/mail/types";

import { readJson, type Vault } from "../device/vault";
import type { Account, AccountKey } from "../state/accounts";
import { within, type Timer } from "../store/limit";
import type { NativeAccount, NativeNotices } from "./native";

/** What notices need of this phone and of this build. */
export interface NoticesPhone {
  readonly native: NativeNotices;
  /** The relay of whoever published this app. */
  readonly relay: string;
  readonly appId: string;
  /**
   * The app is in front of somebody. Undefined: it does not matter. On iOS the proof that the server
   * asks for would be on the screen with the app closed (docs/specs/L2-push.md §6.9, point 5).
   */
  readonly isInFront?: (() => boolean) | undefined;
}

export interface PusherOptions extends NoticesPhone {
  readonly vault: Vault;
  readonly fetchImpl: typeof fetch;
  readonly sha256: (text: string) => string;
  readonly now: () => number;
  readonly timer?: Timer | undefined;
}

/** One sign-in as it can be asked now. */
export interface PushReach {
  readonly client: JmapClient;
  readonly accounts: readonly { readonly account: Account; readonly mailboxes: readonly Mailbox[] }[];
}

/** Of an account, for the settings. `noPush`: its server sends none, or not through the relay of this app. */
export type NoticeStatus = "on" | "off" | "starting" | "failed" | "noPush";

export interface PusherState {
  readonly loaded: boolean;
  /** Why this phone can have none, if so. */
  readonly obstacle: "none" | "play-services" | undefined;
  /** What the system says. */
  readonly isAllowed: boolean;
  /** What the person said to this app. Undefined: nobody asked yet. */
  readonly answer: "yes" | "later" | undefined;
  readonly status: Readonly<Record<AccountKey, NoticeStatus>>;
  /** The folders whose new mail is told, by account. Without an entry, the Inbox. Empty: none. */
  readonly folders: Readonly<Record<AccountKey, readonly string[]>>;
  /** When they stop if nobody opens the app before. Undefined: they do not, or there are none. */
  readonly stopsAt?: number | undefined;
}

/** A subscription, from its keys on this phone to its place on the server. */
interface Subscription extends Partial<Registration> {
  /** On this phone. */
  readonly id: string;
  /** And on the server. */
  readonly serverId?: string;
  readonly vapidKey: string;
  /** Of the name of the phone it was registered with. */
  readonly token: string;
  readonly madeAt: number;
  /** What was asked for, to see when it is not that any more. */
  readonly maps?: string;
  readonly suspendedAt?: number;
}

interface Tended {
  /** Which of the four places of the relay (docs/specs/L2-push.md §6.9, point 12). */
  readonly slot: number;
  readonly current?: Subscription;
  /** On its way to take the place of the other. */
  readonly next?: Subscription;
  readonly checkedAt?: number;
  readonly tries?: number;
  readonly notBefore?: number;
}

type Farewell = Pick<Registration, "endpoint" | "revokeToken" | "expiresAt">;

interface Kept {
  readonly answer?: "yes" | "later";
  readonly folders: Readonly<Record<AccountKey, readonly string[]>>;
  readonly tended: Readonly<Record<string, Tended>>;
  /** Whoever brings the notices was asked for the name of this phone, and may know it. */
  readonly isNamed?: boolean;
  /** Registrations that the relay still has to forget. They say nothing of whom. */
  readonly farewells: readonly Farewell[];
}

const NAME = "push";
const NOTHING: Kept = { folders: {}, tended: {}, farewells: [] };
const SLOTS = [0, 1, 2, 3];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** An endpoint lives for 90 days (§6.9, point 6). */
const RENEW_AFTER = 30 * DAY;
/** And this long before its end somebody is asked to open the app, where only that renews it. */
const REMIND_BEFORE = 5 * DAY;
/** How long a server may say that it cannot send before another subscription is made. */
const SUSPENDED_FOR = DAY;
/** A server erases one that was not proved after 15 minutes. */
const PROOF_WITHIN = 15 * MINUTE;
const CODE_WAIT_MS = 20_000;
const LOOK_EVERY = HOUR;
const PAUSES = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];

/**
 * Keeps one subscription for each sign-in: makes it, proves it, changes it, renews it and ends
 * it, on the phone, at the relay and on the server (docs/specs/L2-push.md §6.9, §10.3).
 *
 * What it rests on:
 *
 * - **Nothing happens until somebody says yes**: no name is asked of Google, and no relay is told.
 * - **Each step is written down before the next one**, so that whatever was left halfway is
 *   found and either finished or ended. The new one is proved before the old one goes.
 * - **Whoever leaves takes the keys first.** From then on nothing that arrives can be read. What
 *   is left to tell the relay names no account, and is told when there is a connection.
 * - **Without any of it the app is the same one.** Nothing waits for this.
 */
export class Pusher {
  private kept: Kept | undefined;
  private loading: Promise<void> | undefined;
  private state: PusherState;
  private readonly listeners = new Set<() => void>();
  private readonly relay: Relay;
  /** One thing at a time: the four places are shared. */
  private line: Promise<unknown> = Promise.resolve();
  /** What is written, one after another: an older state never lands on a newer one. */
  private disk: Promise<unknown> = Promise.resolve();
  private reach: (signInId: string) => PushReach | undefined = () => undefined;
  private readonly gone = new Set<string>();
  private readonly told = new Map<string, string>();
  private codes: (() => void)[] = [];
  /** What the phone was told last. Undefined: nothing since the app started. */
  private remindsAt: number | undefined;

  constructor(private readonly options: PusherOptions) {
    const { native } = options;
    this.relay = new Relay(options.relay, options.fetchImpl);
    this.state = { loaded: false, obstacle: native.obstacle() ?? undefined, isAllowed: native.isAllowed(), answer: undefined, status: {}, folders: {} };
    native.addListener("onVerification", () => {
      const waiting = this.codes;
      this.codes = [];
      for (const go of waiting) go();
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): PusherState => this.state;

  private patch(change: Partial<PusherState>): void {
    const next = { ...this.state, ...change };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private say(accounts: readonly Account[], status: NoticeStatus): void {
    this.patch({ status: { ...this.state.status, ...Object.fromEntries(accounts.map(({ key }) => [key, (this.state.folders[key]?.length ?? 1) === 0 ? "off" : status])) } });
  }

  // -------------------------------------------------------------------------
  // what is written down
  // -------------------------------------------------------------------------

  load(): Promise<void> {
    this.loading ??= (async () => {
      const read = (await readJson(this.options.vault, NAME)) as Partial<Kept> | undefined;
      const kept = { ...NOTHING, ...read };
      this.kept = kept;
      this.patch({ loaded: true, answer: kept.answer, folders: kept.folders });
    })().catch((error: unknown) => {
      this.loading = undefined;
      throw error;
    });
    return this.loading;
  }

  /** On the phone when it resolves. */
  private async write(change: (kept: Kept) => Kept): Promise<void> {
    await this.load();
    this.kept = change(this.kept ?? NOTHING);
    const written = this.disk.then(() => this.options.vault.set(NAME, JSON.stringify(this.kept)));
    this.disk = written.catch(() => undefined);
    await written;
  }

  private tended(signInId: string): Tended | undefined {
    return this.kept?.tended[signInId];
  }

  /** What is known of a sign-in that is still here. One that leaves is not written again. */
  private async note(signInId: string, change: (tended: Tended) => Tended): Promise<void> {
    if (this.gone.has(signInId)) throw new Left();
    // Looked at again at the very moment: it may have left since.
    await this.write((kept) => (this.gone.has(signInId) ? kept : { ...kept, tended: { ...kept.tended, [signInId]: change(kept.tended[signInId] ?? { slot: freeSlot(kept.tended) }) } }));
    if (this.gone.has(signInId)) throw new Left();
  }

  // -------------------------------------------------------------------------
  // what the person says
  // -------------------------------------------------------------------------

  /** They want them. The system asks if it has to. True when it lets them be shown. */
  async enable(): Promise<boolean> {
    const { native } = this.options;
    if (!native.isAllowed()) await native.ask().catch(() => undefined);
    const isAllowed = native.isAllowed();
    await this.write((kept) => ({ ...kept, answer: isAllowed ? "yes" : "later" }));
    this.patch({ isAllowed, answer: isAllowed ? "yes" : "later" });
    return isAllowed;
  }

  async later(): Promise<void> {
    await this.write((kept) => ({ ...kept, answer: "later" }));
    this.patch({ answer: "later" });
  }

  /** The folders of an account whose new mail is told. None: nothing of it is. */
  async choose(key: AccountKey, folders: readonly string[]): Promise<void> {
    await this.write((kept) => ({ ...kept, folders: { ...kept.folders, [key]: folders } }));
    this.patch({ folders: this.kept?.folders ?? {}, status: { ...this.state.status, [key]: folders.length === 0 ? "off" : "starting" } });
  }

  // -------------------------------------------------------------------------
  // keeping them
  // -------------------------------------------------------------------------

  attach(reach: (signInId: string) => PushReach | undefined): void {
    this.reach = reach;
  }

  /** What the button of a notice does, as the person set it. */
  configure(removal: "archive" | "delete"): void {
    const made = Object.values(this.kept?.tended ?? {}).flatMap(({ current }) => current?.madeAt ?? []);
    this.options.native.configure(removal, made.length === 0 ? 0 : Math.min(...made) + RENEW_AFTER);
    this.remind();
  }

  /**
   * Where only the app in front renews them (§6.9, point 5), the phone says by itself when they are about
   * to stop. Each renewal puts it off, and without any subscription there is nothing to say.
   */
  private remind(): void {
    const { native, isInFront, now } = this.options;
    if (isInFront === undefined) return;
    const ends = Object.values(this.kept?.tended ?? {}).flatMap(({ current }) => current?.expiresAt ?? []);
    const stopsAt = ends.length === 0 ? undefined : Math.min(...ends);
    this.patch({ stopsAt: stopsAt !== undefined && stopsAt > now() ? stopsAt : undefined });
    let at = stopsAt === undefined ? 0 : stopsAt - REMIND_BEFORE;
    if (stopsAt !== undefined && at <= now()) {
      // It was said, or is about to be. With nobody in front it is left as it is, or it would be put off for ever.
      if (!isInFront()) return;
      // They are here and it could not be renewed: again tomorrow.
      at = now() + DAY;
    }
    if (at === this.remindsAt) return;
    this.remindsAt = at;
    void native.remind?.(at).catch(() => {
      this.remindsAt = undefined;
    });
  }

  /** Whatever is left of any other sign-in goes: one that is not here, or that ended, as after a crash in the middle. */
  async keepOnly(signInIds: readonly string[]): Promise<void> {
    await this.load();
    const native = await this.options.native.subscriptions().catch(() => []);
    const all = new Set([...Object.keys(this.kept?.tended ?? {}), ...native.map(({ signIn }) => signIn)]);
    for (const id of all) if (!signInIds.includes(id)) await this.erase(id);
  }

  /** Something may not be as it should: `isForced` when there is a reason to look now. */
  tend(signInIds: readonly string[], isForced = false): Promise<void> {
    const work = this.line.then(async () => {
      await this.load();
      this.patch({ isAllowed: this.options.native.isAllowed() });
      for (const id of signInIds) if (!this.gone.has(id)) await this.tendOne(id, isForced);
      // One that could not be forgotten when they were turned off.
      if (!this.isWanted) await this.forgetPhone();
      await this.sayGoodbye();
    });
    this.line = work.catch(() => undefined);
    return work.catch(() => undefined);
  }

  private get isWanted(): boolean {
    const { answer, isAllowed, obstacle } = this.state;
    return answer === "yes" && isAllowed && obstacle === undefined;
  }

  private async tendOne(id: string, isForced: boolean): Promise<void> {
    const reach = this.reach(id);
    if (!this.isWanted) {
      if (this.tended(id) !== undefined) await this.stop(id, reach).catch(() => undefined);
      this.say(reach?.accounts.map(({ account }) => account) ?? [], "off");
      return;
    }
    if (reach === undefined) return;
    const accounts = reach.accounts.map(({ account }) => account);
    // Its folders are not known yet. Whoever hears of them calls again.
    if (reach.accounts.length === 0 || reach.accounts.some(({ mailboxes }) => mailboxes.length === 0)) return;
    const wishes = reach.accounts.flatMap(({ account, mailboxes }): PushWish[] => {
      const inbox = mailboxes.find(({ role }) => role === "inbox")?.id;
      const known = new Set(mailboxes.map((mailbox) => mailbox.id));
      const folders = (this.kept?.folders[account.key] ?? (inbox === undefined ? [] : [inbox])).filter((folder) => known.has(folder));
      return folders.length === 0 ? [] : [{ accountId: account.ref.accountId, folders, inbox }];
    });
    try {
      if (wishes.length === 0) {
        if (this.tended(id) !== undefined) await this.stop(id, reach);
        this.say(accounts, "off");
        return;
      }
      const status = await this.keepOne(id, reach.client, wishes, isForced);
      this.say(accounts, status);
      // Only of one that can have them: it leaves the address in the settings of the phone.
      if (status !== "noPush") await this.describe(id, accounts);
      if (status === "on") await this.note(id, ({ tries: _tries, notBefore: _notBefore, ...rest }) => rest);
    } catch (error) {
      if (error instanceof Left) return;
      this.say(accounts, this.tended(id)?.current === undefined ? "failed" : "on");
      const tries = this.tended(id)?.tries ?? 0;
      const pause = PAUSES[Math.min(tries, PAUSES.length - 1)] ?? HOUR;
      await this.note(id, (tended) => ({ ...tended, tries: tries + 1, notBefore: this.options.now() + pause })).catch(() => undefined);
    }
  }

  /** What the notices of these accounts say and offer. */
  private async describe(id: string, accounts: readonly Account[]): Promise<void> {
    const text = nativeAccounts(accounts);
    if (this.told.get(id) === text) return;
    await this.options.native.describe(id, text);
    this.told.set(id, text);
  }

  /** The name of this phone. That it was asked for is written down first: it is what says that there is something to forget. */
  private async token(): Promise<string> {
    if (this.kept?.isNamed !== true) await this.write((kept) => ({ ...kept, isNamed: true }));
    return this.options.native.token();
  }

  /** The phone does not show what comes through this one any more, and waits for another. */
  private async isBehind({ id }: Subscription): Promise<boolean> {
    return (await this.options.native.subscriptions()).find((one) => one.id === id)?.isBehind === true;
  }

  private async keepOne(id: string, client: JmapClient, wishes: readonly PushWish[], isForced: boolean): Promise<NoticeStatus> {
    const { native, now } = this.options;
    let offer = pushOfferOf(client.currentSession ?? (await client.fetchSession()));
    if (!this.isServed(offer)) {
      if (this.tended(id) !== undefined) await this.stop(id, { client, accounts: [] });
      return "noPush";
    }
    const maps = JSON.stringify(mapsOf(wishes));
    const token = this.options.sha256(await this.token());
    const { current, next, checkedAt = 0, notBefore = 0 } = this.tended(id) ?? {};
    const isSame = (one: Subscription | undefined): boolean => one?.token === token && one.vapidKey === offer?.vapidKey;
    const isYoung = current !== undefined && now() - current.madeAt < RENEW_AFTER;
    const isGood = isSame(current) && isYoung && !(await this.isBehind(current));
    if (next === undefined && isGood && current.maps === maps && !isForced && now() - checkedAt < LOOK_EVERY) return "on";
    if (now() < notBefore && !isForced) return current === undefined ? "failed" : "on";

    const api = new PushSubscriptions(client);
    const { subscriptions, sessionState } = await api.list();
    if (client.currentSession?.state !== sessionState) {
      // Its key may be another one (RFC 9749 §5).
      offer = pushOfferOf(await client.fetchSession());
      if (!this.isServed(offer)) return this.stop(id, { client, accounts: [] }).then(() => "noPush" as const);
    }
    const here = new Map((await native.subscriptions()).map((one) => [one.id, one]));
    const there = new Map(subscriptions.map((one) => [one.id, one]));
    const stateOf = (one: Subscription | undefined): string | undefined => (one?.serverId === undefined || !here.has(one.id) ? undefined : there.get(one.serverId)?.state);

    // One that was being proved when the app was closed.
    if (next !== undefined) {
      const isOnTime = isSame(next) && stateOf(next) !== undefined && now() - next.madeAt < PROOF_WITHIN;
      if (isOnTime && (await this.prove(id, api, next))) return "on";
      await this.drop(id, "next", api);
    }
    const state = stateOf(current);
    const suspendedAt = state === "suspended" ? (current?.suspendedAt ?? now()) : undefined;
    const isTired = suspendedAt !== undefined && now() - suspendedAt >= SUSPENDED_FOR;
    if (current?.serverId !== undefined && state !== undefined && state !== "closing" && state !== "pending" && isGood && !isTired) {
      if (current.maps !== maps) await api.change(current.serverId, wishes);
      // The app was closed between the two.
      if (typeof here.get(current.id)?.code === "string") await native.proved(current.id).catch(() => undefined);
      const { suspendedAt: _before, ...rest } = current;
      await this.note(id, (tended) => ({ ...tended, checkedAt: now(), current: { ...rest, maps, ...(suspendedAt === undefined ? {} : { suspendedAt }) } }));
      return "on";
    }
    // Whoever opens the app finds it still to do.
    if (this.options.isInFront?.() === false) return current === undefined ? "starting" : "on";
    return await this.renew(id, api, wishes, { offer, token, maps, others: subscriptions.map((one) => one.id).filter((one) => one !== current?.serverId || state === undefined) });
  }

  /** Whether the server of this session could send any to this app. */
  isOffered(session: Parameters<typeof pushOfferOf>[0]): boolean {
    return this.isServed(pushOfferOf(session));
  }

  private isServed(offer: PushOffer | undefined): offer is PushOffer {
    return offer?.hosts.includes(this.relay.host) === true;
  }

  /** Another one, next to the one there is until it is proved. */
  private async renew(
    id: string,
    api: PushSubscriptions,
    wishes: readonly PushWish[],
    { offer, token, maps, others }: { readonly offer: PushOffer; readonly token: string; readonly maps: string; readonly others: readonly string[] },
  ): Promise<NoticeStatus> {
    const { native, now, appId } = this.options;
    // What nobody here has the keys of only takes room.
    await api.destroy(others);
    const { current } = this.tended(id) ?? {};
    if (offer.most < 2 && current?.serverId !== undefined && !others.includes(current.serverId)) await api.destroy([current.serverId]);
    const accounts = nativeAccounts(this.reach(id)?.accounts.map(({ account }) => account) ?? []);
    const { id: name, p256dh, auth } = await native.create(id, accounts);
    let next: Subscription = { id: name, vapidKey: offer.vapidKey, token, madeAt: now() };
    const keep = async (change: Partial<Subscription>): Promise<void> => {
      next = { ...next, ...change };
      await this.note(id, (tended) => ({ ...tended, next }));
    };
    try {
      await keep({});
      const { slot } = this.tended(id) ?? { slot: 0 };
      await keep(await this.relay.register({ platform: native.platform?.() ?? "fcm", app: appId, token: await this.token(), vapidKey: offer.vapidKey, slot }));
      await keep({ maps, serverId: await api.create({ deviceClientId: name, url: next.endpoint ?? "", keys: { p256dh, auth }, wishes }) });
    } catch (error) {
      // It may not be written down: it left meanwhile, or there is no room.
      if (this.tended(id)?.next?.id === name) await this.drop(id, "next", api).catch(() => undefined);
      else await this.end([next], undefined).catch(() => undefined);
      throw error;
    }
    return (await this.prove(id, api, next)) ? "on" : "starting";
  }

  /** Gives back to the server what it sent there, of one that it still waits for. False: it did not arrive yet, and it is looked at again. */
  private async prove(id: string, api: PushSubscriptions, next: Subscription): Promise<boolean> {
    const { native, now, timer } = this.options;
    const codeNow = async (): Promise<string | null | undefined> => (await native.subscriptions()).find((one) => one.id === next.id)?.code;
    const arrived = new Promise<void>((resolve) => this.codes.push(resolve));
    let code = await codeNow();
    if (typeof code !== "string") {
      await within(arrived, CODE_WAIT_MS, undefined, timer);
      code = await codeNow();
    }
    if (typeof code !== "string" || next.serverId === undefined) return false;
    await api.verify(next.serverId, code);
    const { current: old } = this.tended(id) ?? {};
    await this.note(id, ({ next: _next, ...tended }) => ({ ...tended, current: next, checkedAt: now() }));
    await native.proved(next.id).catch(() => undefined);
    if (old !== undefined) await this.end([old], api);
    return true;
  }

  private async drop(id: string, which: "current" | "next", api: PushSubscriptions | undefined): Promise<void> {
    const one = this.tended(id)?.[which];
    if (one === undefined) return;
    await this.write((kept) => {
      const { [which]: _gone, ...rest } = kept.tended[id] ?? { slot: 0 };
      return { ...kept, tended: { ...kept.tended, [id]: rest } };
    });
    await this.end([one], api);
  }

  /** Nothing of these arrives any more: here at once, and there when it can be told. */
  private async end(all: readonly Subscription[], api: PushSubscriptions | undefined): Promise<void> {
    await this.leaveBehind(all);
    for (const { id } of all) await this.options.native.erase(id).catch(() => false);
    await api?.destroy(all.flatMap(({ serverId }) => serverId ?? [])).catch(() => undefined);
  }

  private async leaveBehind(all: readonly Subscription[]): Promise<void> {
    const farewells = all.flatMap(({ endpoint, revokeToken, expiresAt }) => (endpoint === undefined || revokeToken === undefined || expiresAt === undefined ? [] : [{ endpoint, revokeToken, expiresAt }]));
    if (farewells.length > 0) await this.write((kept) => ({ ...kept, farewells: [...kept.farewells, ...farewells] }));
  }

  /** The person does not want them, of one sign-in or of any. The account stays. */
  private async stop(id: string, reach: PushReach | undefined): Promise<void> {
    const { current, next } = this.tended(id) ?? {};
    const all = [current, next].filter((one) => one !== undefined);
    await this.end(all, reach === undefined ? undefined : new PushSubscriptions(reach.client));
    await this.options.native.clear(id).catch(() => undefined);
    await this.write((kept) => ({ ...kept, tended: without(kept.tended, id) }));
    this.told.delete(id);
    await this.forgetPhone();
  }

  /** Without anybody to tell, Google does not have to know this phone either. */
  private async forgetPhone(): Promise<void> {
    // Asking to forget it would be the first that whoever brings them hears of a phone that never wanted any.
    if (this.kept?.isNamed !== true || Object.keys(this.kept.tended).length > 0) return;
    const isForgotten = await this.options.native.forgetToken().then(() => true, () => false);
    if (isForgotten) await this.write(({ isNamed: _forgotten, ...kept }) => kept).catch(() => undefined);
  }

  /**
   * A sign-in leaves this phone, whoever says so. It does not wait for what is under way, that
   * finds out by itself. True when nothing of it is left here.
   */
  async erase(id: string): Promise<boolean> {
    this.gone.add(id);
    const { native, vault } = this.options;
    const isGone = await native.eraseSignIn(id).catch(() => false);
    try {
      await this.load();
      const { slot, current, next } = this.tended(id) ?? {};
      await this.leaveBehind([current, next].filter((one) => one !== undefined));
      const isIts = (key: string): boolean => key.split("|")[1] === encodeURIComponent(id).replaceAll("~", "%7E").replaceAll("%", "~");
      const others = <T>(all: Readonly<Record<string, T>>): Readonly<Record<string, T>> => Object.fromEntries(Object.entries(all).filter(([key]) => !isIts(key)));
      // With something of it left, its name stays: it is what the next start would know it by.
      await this.write((kept) => ({ ...kept, tended: { ...without(kept.tended, id), ...(isGone || slot === undefined ? {} : { [id]: { slot } }) }, folders: others(kept.folders) }));
      this.patch({ folders: this.kept?.folders ?? {}, status: others(this.state.status) });
      this.told.delete(id);
      this.remind();
      const { tended = {} } = ((await readJson(vault, NAME)) as Partial<Kept> | undefined) ?? {};
      void this.forgetPhone().then(() => this.sayGoodbye());
      return isGone && !(id in tended);
    } catch {
      return false;
    }
  }

  /** Tells the relay what it can forget, until it says that it did. */
  async sayGoodbye(): Promise<void> {
    for (const one of this.kept?.farewells ?? []) {
      const isOver = one.expiresAt <= this.options.now() || (await this.relay.revoke(one).catch(() => false));
      if (isOver) await this.write((kept) => ({ ...kept, farewells: kept.farewells.filter(({ endpoint }) => endpoint !== one.endpoint) })).catch(() => undefined);
    }
  }

  /**
   * Nothing of a sign-in is told any more, from this moment. An order to erase comes before this on the
   * disk of the app, that the extension of iOS cannot see: without its keys it can say nothing.
   */
  hush(id: string): void {
    void this.options.native.hush?.(id).catch(() => undefined);
  }

  /** Something of this waits for a connection. */
  get isWaiting(): boolean {
    return (this.kept?.farewells.length ?? 0) > 0;
  }

  /** Those that the phone was told are over, for the app to ask their servers. */
  async hints(): Promise<readonly string[]> {
    const all = await this.options.native.subscriptions().catch(() => []);
    return [...new Set(all.filter(({ isRevoked }) => isRevoked).map(({ signIn }) => signIn))];
  }
}

/** It left the phone while something was being done for it. */
class Left extends Error {}

const without = <T>(all: Readonly<Record<string, T>>, id: string): Readonly<Record<string, T>> => {
  const { [id]: _gone, ...rest } = all;
  return rest;
};

/** The least used, and the first of them: with five sign-ins, two share. */
function freeSlot(tended: Kept["tended"]): number {
  const used = (slot: number): number => Object.values(tended).filter((one) => one.slot === slot).length;
  return SLOTS.reduce((best, slot) => (used(slot) < used(best) ? slot : best));
}

const nativeAccounts = (accounts: readonly Account[]): string =>
  JSON.stringify(accounts.map(({ ref, address, readOnly }): NativeAccount => ({ id: ref.accountId, server: ref.server, address, canWrite: !readOnly })));
