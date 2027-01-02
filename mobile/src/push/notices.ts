import type { PhoneMail } from "../mail/phoneMail";
import type { PhoneSettingsStore } from "../settings/phoneSettings";
import { accountKey, type AccountKey } from "../state/accounts";
import { NoticeActs, PATIENCE_MS, refOf, type Doing } from "./acts";
import type { NativeNotices } from "./native";
import type { PushReach } from "./pusher";
import { until } from "./until";

/**
 * The notices of this phone and its mail, one for the other, with the screens or without them:
 * what was done from a notice, what was read here, and keeping the subscriptions.
 */
export class Notices {
  readonly acts: NoticeActs;
  /** Of the store, up to where the notices heard. */
  private heard = 0;
  /** What was said of how many are not read, by account. */
  private readonly told = new Map<string, number>();

  constructor(
    private readonly mail: PhoneMail,
    private readonly native: NativeNotices,
    private readonly options: Pick<Doing, "strings" | "patienceMs"> & { readonly settings: Pick<PhoneSettingsStore, "getState"> },
  ) {
    this.acts = new NoticeActs({ ...options, mail, native });
    mail.signIns.pusher?.attach((id) => this.reach(id));
  }

  /** What is being written on this phone, with the answers from notices. */
  get writing(): PhoneMail["writing"] {
    return this.mail.writing;
  }

  /** Those whose session is good. */
  private get signInIds(): readonly string[] {
    return this.mail.signIns.getState().signIns.flatMap(({ id, ended }) => (ended === undefined ? [id] : []));
  }

  private reach(signInId: string): PushReach | undefined {
    const { store } = this.mail;
    const accounts = store.getState().accounts.filter(({ ref }) => ref.signInId === signInId);
    // With its session open: before, nobody knows what its server offers.
    const client = accounts.map(({ key }) => store.client(key)).find((one) => one?.currentSession !== undefined);
    return client === undefined ? undefined : { client, accounts: accounts.map((account) => ({ account, mailboxes: store.mailboxes(account.key) })) };
  }

  /** Whether there is any account here that can have them. */
  get isOffered(): boolean {
    const { signIns, isBorrowed } = this.mail;
    return !isBorrowed && this.signInIds.some((id) => signIns.pusher?.isOffered(this.reach(id)?.client.currentSession) === true);
  }

  /** What is left of a sign-in that ended, or that is not here, goes. Its session cannot be asked for anything any more. */
  async tidy(): Promise<void> {
    if (!this.mail.isBorrowed) await this.mail.signIns.pusher?.keepOnly(this.signInIds);
  }

  /** Looks at the subscriptions of every sign-in that can be asked. */
  async tend(isForced = false): Promise<void> {
    const { signIns, isBorrowed } = this.mail;
    if (isBorrowed) return;
    await signIns.pusher?.tend(this.signInIds, isForced);
    this.configure();
    // One that was just made does not know yet.
    this.told.clear();
    this.count();
  }

  /**
   * With nobody looking (task.ts): what was done, what a notice said of a session, and a
   * subscription whose time came. Resolves to whether something is left for when there is a
   * connection.
   */
  async work(): Promise<boolean> {
    const { mail } = this;
    const { signIns, store } = mail;
    await mail.load();
    // Opening its accounts is using their sessions. One that a notice said is over is still asked about: it may have to be erased.
    if (this.native.isUnused?.() === true) return !(await this.ask());
    const leave = mail.use();
    try {
      const isAsked = await this.ask();
      const isTaken = await this.acts.run();
      const areSent = await Promise.all(store.getState().accounts.map(({ key }) => mail.kept?.flush(key).catch(() => false) ?? Promise.resolve(true)));
      await mail.write();
      await this.opened();
      await this.tend();
      await this.acts.settled();
      const isWriting = [...mail.writing.getState().drafts.values()].some(({ sending }) => sending !== undefined && ["queued", "creating", "submitting"].includes(sending.stage));
      return !isAsked || !isTaken || areSent.includes(false) || isWriting || signIns.pusher?.isWaiting === true;
    } finally {
      leave();
    }
  }

  /** Each server answered, or it is known that it does not. */
  private opened(): Promise<boolean> {
    const { store } = this.mail;
    const isKnown = (id: string): boolean => this.reach(id) !== undefined || store.getState().trouble[id] !== undefined;
    return until(() => this.signInIds.every(isKnown), store.subscribe, this.options.patienceMs ?? PATIENCE_MS);
  }

  /** What the button of a notice does follows what the person set for this phone. */
  configure(): void {
    this.mail.signIns.pusher?.configure(this.options.settings.getState().removal);
  }

  /** What a notice said is over is asked to its server. True when each one answered. */
  async ask(): Promise<boolean> {
    const { signIns } = this.mail;
    const hints = (await signIns.pusher?.hints()) ?? [];
    const answers = await Promise.all(
      hints.map(async (id) => {
        const said = await signIns.check(id);
        if (said === "open") await this.native.notRevoked(id).catch(() => undefined);
        return said !== "silent";
      }),
    );
    return !answers.includes(false);
  }

  /** What was read, or put away, on the screens leaves the notices. Call it when the store changes. */
  follow(): void {
    this.count();
    const { acts, accounts } = this.mail.store.getState();
    const fresh = acts.filter(({ id }) => id > this.heard);
    if (fresh.length === 0) return;
    this.heard = Math.max(...fresh.map(({ id }) => id));
    if (this.mail.isBorrowed) return;
    for (const { key, ref } of accounts) {
      const ids = fresh.flatMap(({ wishes }) => (wishes[key] ?? []).flatMap((wish) => (wish.kind === "mute" || (wish.kind === "keywords" && wish.set.$seen !== true) ? [] : wish.ids)));
      if (ids.length > 0) void this.native.seen(ref.signInId, ref.accountId, ids).catch(() => undefined);
    }
  }

  /** The number on the icon is the Inbox's, as the one that the server sends with each notice. */
  private count(): void {
    const { native } = this;
    if (native.unread === undefined || this.mail.isBorrowed) return;
    const { store } = this.mail;
    for (const { key, ref } of store.getState().accounts) {
      const count = store.mailboxes(key).find(({ role }) => role === "inbox")?.unreadEmails;
      if (count === undefined || this.told.get(key) === count) continue;
      this.told.set(key, count);
      void native.unread(ref.signInId, ref.accountId, count).catch(() => this.told.delete(key));
    }
  }

  /** What a tap asks to open, once its account is known. Undefined: nothing, or it left. */
  opening(): { readonly account: AccountKey; readonly email: string | undefined; readonly draft: string | undefined } | undefined {
    const asked = this.native.opening();
    const ref = asked === null ? undefined : refOf(this.mail, asked);
    return ref === undefined ? undefined : { account: accountKey(ref), email: asked?.email ?? undefined, draft: asked?.draft ?? undefined };
  }
}
