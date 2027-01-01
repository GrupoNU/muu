import type { JmapClient } from "@muu/core/api/jmap";
import type { Email, Mailbox } from "@muu/core/mail/types";
import { isRepeatable, withoutNames, type Wish } from "@muu/core/mail/wishes";
import { refetchEmails } from "@muu/core/mail/write";

import { ActionRows } from "../store/actions";
import { openCopy } from "../store/copy";
import { StoreError } from "../store/db";
import { KeptFiles, type SealedFiles } from "../store/files";
import type { Keeper } from "../store/keeper";
import { within, type Timer } from "../store/limit";
import { secondOf } from "../store/mail";
import { prepareOwn } from "../store/own";
import { epochOf, Gate, MailSync, type SyncOptions, type SyncStatus } from "../store/sync";
import { Wishes, type Report, type WishesStatus } from "../store/wishes";
import type { Account, AccountKey } from "./accounts";
import type { AboutMail } from "./mailStore";
import type { ActionId, Acted, Known, MailSource, Outcome, Triage } from "./source";
import { KeptReading, type Reading } from "./reading";
import { StoredPages, type Page } from "./storedPages";
import { shownIn, type View } from "./view";

export interface KeptMailsOptions extends Pick<SyncOptions, "isMetered" | "small" | "now" | "timer"> {
  readonly keeper: Pick<Keeper, "open" | "openMail" | "closeMail" | "eraseMail" | "refillMail" | "keepAgain" | "damages" | "isWritten" | "watchCopies">;
  /**
   * Where the files of messages are kept, and names for them that nobody can guess. Without it,
   * neither they are, nor the text of any message before somebody opens it.
   */
  readonly sealed?: { readonly files: SealedFiles; readonly random: () => string } | undefined;
  /** A round ended, that somebody asked for: what is on the screen was read before it. */
  readonly onHeard?: (key: AccountKey) => void;
  /** Something that was done here did not go well. It may be of another day. */
  readonly onReport?: (key: AccountKey, report: Report) => void;
  /** What waits for its server is not the same any more. */
  readonly onWaiting?: (key: AccountKey) => void;
  /** {@link KeptMails.trouble} is not the same any more. */
  readonly onTrouble?: (key: AccountKey) => void;
}

/**
 * What the person has to know of the copy of an account. `full`: there is no room to keep more.
 * `refilling`: it was damaged, and is downloaded again. `failing`: that happened too many times.
 */
export type CopyTrouble = "full" | "refilling" | "failing";

export interface KeepOptions {
  readonly account: Pick<Account, "key" | "ref">;
  /** With its session open. Without it, only what is on the phone is shown, until the rounds open one. */
  readonly client: JmapClient;
  /** Where the list reads from without a copy, and where actions go. */
  readonly source: MailSource;
  /** What the server said last. Without folders, the ones on the phone. */
  readonly known: () => Known;
}

/**
 * What the phone takes to open a store, at the most. A Keystore can hang, and then the app goes
 * on without it: the first who asks waits this long, and nobody else until it answers, whatever
 * they ask for. The keeper does one thing at a time, so all of it hangs.
 */
const PATIENCE_MS = 5_000;

class Patience {
  private late = 0;

  /** `onAnswer`: what hung answered, and whoever went on without it can ask again. */
  constructor(
    private readonly onAnswer: () => void,
    private readonly timer?: Timer,
  ) {}

  for<T>(work: () => Promise<T>): () => Promise<T> {
    return async () => {
      if (this.late > 0) throw new StoreError("unknown");
      const asked = work();
      const said = await within(asked.then((value) => ({ value })), PATIENCE_MS, undefined, this.timer);
      if (said !== undefined) return said.value;
      this.late += 1;
      const over = (): void => {
        this.late -= 1;
        if (this.late === 0) this.onAnswer();
      };
      void asked.then(over, over);
      throw new StoreError("unknown");
    };
  }
}

/** In `meta` of the copy: it goes with it. */
const ABOUT = "about";

interface One {
  readonly copy: SyncOptions["copy"];
  readonly signInId: string;
  readonly accountId: string;
  readonly sync: MailSync;
  /** It outlives a session that is opened again: what it was sending goes on. */
  readonly wishes: Wishes;
  readonly reading: Reading;
  /** What was said last of its trouble, and the last damage that it got over. */
  told?: CopyTrouble | undefined;
  mended?: number | undefined;
}

/**
 * The mail that is kept on the phone, of every account (docs/specs/L2-mobile-store.md §7, §12.1).
 *
 * The only place that makes a {@link MailSync} and that closes it. There is one for each
 * account, because two over one copy would bring back what the other took away; and it ends
 * with what its {@link Keeper} says: a session that is over, an account that is not listed,
 * an order to erase, a person who enters again.
 */
export class KeptMails {
  private readonly all = new Map<AccountKey, One>();
  /** What was done with a server that does not keep its word any more: it is not sent, nor forgotten. */
  private readonly idle = new Map<AccountKey, Pick<One, "signInId" | "accountId" | "wishes">>();
  private readonly gate = new Gate();
  private readonly patience: Patience;
  private front = false;
  private scrolling = false;

  constructor(private readonly options: KeptMailsOptions) {
    this.patience = new Patience(() => {
      this.askAgain();
    }, options.timer);
    options.keeper.watchCopies({
      leaving: (signInId, accountId) => {
        this.close(signInId, accountId);
      },
      erasing: (signInId, accountId) => {
        for (const one of this.all.values()) if (one.signInId === signInId && one.accountId === accountId) one.sync.reset();
      },
      available: (signInId, accountId) => {
        this.askAgain(signInId, accountId);
      },
      reopened: (signInId, accountId, isNew) => {
        for (const one of [...this.all.values(), ...this.idle.values()]) if (one.signInId === signInId && one.accountId === accountId) one.wishes.reopened(isNew);
      },
    });
  }

  /**
   * The same source, over the copy of the phone. Without the contract of exact changes it is
   * the one that was given: ids would be of days ago, and nobody checks them before an action.
   */
  keep({ account: { key, ref }, client, source, known: said }: KeepOptions): MailSource {
    const { signInId, accountId } = ref;
    const before = this.all.get(key);
    const { currentSession: session } = client;
    before?.sync.close();
    const wishes = this.wishesOf(key, signInId, accountId);
    if (session !== undefined && epochOf(session) === null) {
      this.all.delete(key);
      this.idle.set(key, { signInId, accountId, wishes });
      wishes.detach();
      return source;
    }
    this.idle.delete(key);
    const { keeper, sealed, onHeard: _onHeard, onReport: _onReport, onWaiting: _onWaiting, onTrouble: _onTrouble, ...options } = this.options;
    const copy = this.patience.for(() => openCopy(keeper, ref.signInId, ref.accountId));
    const files =
      sealed === undefined
        ? undefined
        : new KeptFiles({
            sealed: sealed.files,
            random: sealed.random,
            now: options.now ?? Date.now,
            isShut: () => sync.isShut,
            open: async () => ({ rows: await copy(), account: (await keeper.openMail(ref.signInId, ref.accountId)).account }),
          });
    const sync: MailSync = new MailSync({
      ...options,
      ...(sealed === undefined || files === undefined ? {} : { conditions: () => sealed.files.conditions(), tidyFiles: () => files.tidy().catch(() => undefined) }),
      gate: this.gate,
      onlyExact: true,
      accountId: ref.accountId,
      copy,
      server: { call: (calls, signal) => client.call(calls, undefined, signal), session: (signal) => client.fetchSession(signal) },
      onChange: () => {
        if (this.all.get(key)?.sync !== sync) return;
        this.tellTrouble(key);
        const isNews = sync.rounds > rounds;
        rounds = sync.rounds;
        // What the copy has now is not painted on it any more, and then it is read.
        void wishes.heard().then(() => {
          if (isNews && this.all.get(key)?.sync === sync) this.options.onHeard?.(key);
        });
      },
    });
    let rounds = 0;
    const known = (): readonly Mailbox[] => {
      const { mailboxes } = said();
      return mailboxes.length > 0 ? mailboxes : sync.folders;
    };
    const pages = new StoredPages({
      account: key,
      network: source,
      copy,
      covered: (walk) => sync.covered(walk),
      ready: () => sync.ready(),
      mailboxes: known,
      over: (rows) => wishes.over(rows),
      shown: (view, row) => shownIn(view, known(), row),
      muted: () => said().muted,
      isShut: () => sync.isShut,
      isAlone: () => sync.isAlone,
      timer: options.timer,
    });
    sync.setScrolling(this.scrolling);
    this.all.set(key, { copy, signInId, accountId, sync, wishes, reading: new KeptReading({ ref, sync, copy, client, files }) });
    wishes.attach({ client, accountId, sync, copy, mailboxes: () => said().mailboxes, snoozedName: () => said().snoozedName, hours: () => said().hours });
    wishes.setFront(this.front);
    if (this.front) sync.setFront(true);
    return new KeptSource(source, pages, sync, wishes, (ids) => refetchEmails(client, accountId, ids, ["id", "mailboxIds", "receivedAt"]));
  }

  /** The ones that there are, or others over what is on the disk. */
  private wishesOf(key: AccountKey, signInId: string, accountId: string): Wishes {
    const before = this.all.get(key) ?? this.idle.get(key);
    if (before?.signInId === signInId && before.accountId === accountId) return before.wishes;
    before?.wishes.close();
    const { keeper, now, timer, onReport, onWaiting } = this.options;
    return new Wishes({
      signInId,
      exists: this.patience.for(() => keeper.isWritten(signInId, accountId)),
      rows: this.patience.for(async () => {
        const { own } = await keeper.open(signInId, accountId);
        await prepareOwn(own);
        return new ActionRows(own);
      }),
      now,
      timer,
      onChange: () => onWaiting?.(key),
      onReport: (report) => onReport?.(key, report),
    });
  }

  /** The phone answers again: what it could not store nor read goes on by itself. */
  private askAgain(signInId?: string, accountId?: string): void {
    const isIt = (one: Pick<One, "signInId" | "accountId">): boolean => (signInId === undefined || one.signInId === signInId) && (accountId === undefined || one.accountId === accountId);
    for (const one of [...this.all.values(), ...this.idle.values()]) if (isIt(one)) one.wishes.phoneAnswers();
    for (const one of this.all.values()) if (isIt(one)) void one.sync.hear();
  }

  /** What there is to tell of the copy of an account, if anything. */
  trouble(key: AccountKey): CopyTrouble | undefined {
    const one = this.all.get(key);
    if (one === undefined) return undefined;
    const { trouble, phase } = one.sync.status;
    if (trouble === "full" || trouble === "failing") return trouble;
    if (phase === "equal") return undefined;
    // It goes by itself when everything is here again. Later it may be missing something for other reasons.
    const last = this.damageOf(one);
    return last !== undefined && last !== one.mended ? "refilling" : undefined;
  }

  private damageOf({ signInId, accountId }: One): number | undefined {
    return this.options.keeper.damages(signInId, accountId).at(-1);
  }

  private tellTrouble(key: AccountKey): void {
    const one = this.all.get(key);
    const now = this.trouble(key);
    if (one?.sync.status.phase === "equal") one.mended = this.damageOf(one);
    if (one === undefined || one.told === now) return;
    one.told = now;
    this.options.onTrouble?.(key);
  }

  /** The person asks for the mail to be kept again, although its copy was damaged too many times. */
  async keepAgain(key: AccountKey): Promise<void> {
    const one = this.all.get(key);
    if (one !== undefined) await this.options.keeper.keepAgain(one.signInId, one.accountId);
  }

  /** The phone asks for memory: what nobody is looking at closes, and opens again when somebody does or when it has news. */
  letGo(shown: ReadonlySet<AccountKey>): void {
    for (const [key, { sync, signInId, accountId }] of this.all) {
      if (shown.has(key)) continue;
      sync.sleep();
      this.options.keeper.closeMail(signInId, accountId).catch(() => undefined);
    }
  }

  /** The app is on the screen, or not any more. */
  setFront(front: boolean): void {
    if (front === this.front) return;
    this.front = front;
    for (const { sync, wishes } of this.all.values()) {
      sync.setFront(front);
      wishes.setFront(front);
    }
  }

  /** Where the reader has the messages of an account from. Undefined: nothing of it is kept, and its server is asked. */
  reading(key: AccountKey): Reading | undefined {
    return this.all.get(key)?.reading;
  }

  /** Somebody is moving a list, or not any more: meanwhile nothing is brought that nobody asked for. */
  setScrolling(scrolling: boolean): void {
    if (scrolling === this.scrolling) return;
    this.scrolling = scrolling;
    for (const { sync } of this.all.values()) sync.setScrolling(scrolling);
  }

  networkChanged(): void {
    for (const { sync, wishes } of this.all.values()) {
      sync.networkChanged();
      wishes.networkChanged();
    }
  }

  status(key: AccountKey): SyncStatus | undefined {
    return this.all.get(key)?.sync.status;
  }

  /** What was done here and its server does not have. */
  waiting(key: AccountKey): WishesStatus | undefined {
    return (this.all.get(key) ?? this.idle.get(key))?.wishes.status;
  }

  /** Sends what waits, with the app behind too. True when nothing is left. */
  flush(key: AccountKey): Promise<boolean> {
    return this.all.get(key)?.wishes.flush() ?? Promise.resolve(true);
  }

  /** The person had this in front of them, and says so. */
  saw(key: AccountKey, one: WishesStatus["wrong"][number]): Promise<void> {
    return (this.all.get(key) ?? this.idle.get(key))?.wishes.saw(one) ?? Promise.resolve();
  }

  /** The person said what to do with what is not sent without asking. */
  settleHeld(key: AccountKey, isWanted: boolean): Promise<void> {
    return (this.all.get(key) ?? this.idle.get(key))?.wishes.settleHeld(isWanted) ?? Promise.resolve();
  }

  /** What was waiting for a connection without a limit. */
  downloadNow(key: AccountKey): void {
    this.all.get(key)?.sync.downloadNow();
  }

  /** What the server said last of the account, apart from its mail: for when it does not answer. */
  remember(key: AccountKey, about: AboutMail): void {
    const one = this.all.get(key);
    if (one === undefined) return;
    one.copy().then((copy) => copy.write({ meta: { [ABOUT]: JSON.stringify(about) } })).catch(() => {
      // It is asked for again each time that there is a server.
    });
  }

  /** What is on the phone of an account that was kept. Undefined: nothing that can be shown. */
  async recall(key: AccountKey): Promise<{ readonly mailboxes: readonly Mailbox[]; readonly about: Partial<AboutMail> } | undefined> {
    const one = this.all.get(key);
    if (one === undefined) return undefined;
    await Promise.all([one.sync.ready(), one.wishes.ready()]);
    const { folders } = one.sync;
    if (folders.length === 0) return undefined;
    const about = await (await one.copy()).meta(ABOUT);
    return { mailboxes: folders, about: about === undefined ? {} : (JSON.parse(about) as Partial<AboutMail>) };
  }

  /** Nothing is asked nor written for these any more. Without a sign-in: for nobody. */
  close(signInId?: string, accountId?: string): void {
    for (const [key, one] of [...this.all, ...this.idle]) {
      if ((signInId === undefined || one.signInId === signInId) && (accountId === undefined || one.accountId === accountId)) this.drop(key);
    }
  }

  private drop(key: AccountKey): void {
    this.all.get(key)?.sync.close();
    this.all.get(key)?.wishes.close();
    this.all.delete(key);
    this.idle.get(key)?.wishes.close();
    this.idle.delete(key);
  }
}

/** Nothing was done, and all of it is said to be so. */
const nothingDone = (wishes: readonly Wish[]): Outcome => ({ refused: wishes.flatMap((wish) => (wish.kind === "mute" ? wish.threadIds : wish.ids)), missed: [], folderGone: false, lost: false });
/** What is stored is done, for who did it: how it ends is told when it does not go well. */
const STORED: Outcome = { refused: [], missed: [], folderGone: false, lost: false };

/**
 * Reads from the phone, with what was done here on it, and acts there too: every action waits in
 * `own.db` until its server has it (../store/wishes.ts). What has no way back is not stored. It
 * is asked for to the server as always, once, and after everything that was done before it.
 */
class KeptSource implements MailSource {
  readonly isKept = true;
  /** What was asked for without storing it: its number for the network, to take it back. */
  private readonly unstored = new Map<ActionId, Promise<ActionId | undefined>>();

  constructor(
    private readonly network: MailSource,
    private readonly pages: StoredPages,
    private readonly sync: MailSync,
    private readonly wishes: Wishes,
    private readonly placesOf: (ids: readonly string[]) => Promise<readonly Email[]>,
  ) {}

  heed(): Promise<boolean> {
    return this.sync.hear();
  }

  get isStuck(): boolean {
    return this.sync.isStuck;
  }

  page(...asked: Parameters<MailSource["page"]>): Promise<Page> {
    return this.pages.page(...asked);
  }

  act(wishes: readonly Wish[], before: readonly Email[]): Acted {
    if (!wishes.every(isRepeatable)) return { id: 0, reversible: false, settled: this.actOnce(wishes, before).catch(() => nothingDone(wishes)) };
    const { id, reversible, stored } = this.wishes.act(wishes, before);
    return { id, reversible, settled: stored.then(() => STORED, () => this.actUnstored(id, wishes, before)) };
  }

  /** The phone could not store it: it is asked for now, as on a phone that keeps nothing. Without a connection nothing is done. */
  private actUnstored(id: ActionId, wishes: readonly Wish[], before: readonly Email[]): Promise<Outcome> {
    let action: ActionId | undefined;
    const settled = this.wishes.isOver
      ? Promise.resolve(nothingDone(wishes))
      : this.actOnce(wishes, before, (acted) => {
          action = acted;
        }).catch(() => nothingDone(wishes));
    this.unstored.set(id, settled.then(() => action, () => undefined));
    return settled;
  }

  private async actOnce(all: readonly Wish[], before: readonly Email[], onAct?: (id: ActionId) => void): Promise<Outcome> {
    // Something that was done before to the same mail did not get there. What cannot even be read holds up nothing.
    const isDrained = await this.wishes.drained(before).catch(() => onAct !== undefined);
    if (!isDrained && (onAct === undefined || this.wishes.isAbout(before))) return nothingDone(all);
    // Another device may have taken them out of there, and nobody told the phone yet: not those.
    const saw = new Map(before.map((email) => [email.id, email]));
    const now = await this.placesOf(before.map(({ id }) => id));
    const same = new Set(now.filter(({ id, mailboxIds = {}, receivedAt }) => {
      const { mailboxIds: places = {}, receivedAt: date } = saw.get(id) ?? {};
      return secondOf(date) === secondOf(receivedAt) && Object.keys(mailboxIds).some((folder) => places[folder] === true);
    }).map(({ id }) => id));
    const missed = before.map(({ id }) => id).filter((id) => !same.has(id));
    const wishes = withoutNames(all, new Set(missed));
    let outcome = STORED;
    if (wishes.length > 0) {
      const { id, settled } = this.network.act(wishes, before);
      onAct?.(id);
      outcome = await settled;
    }
    if (outcome.lost) void this.sync.hear();
    else this.wishes.sawDone(withoutNames(wishes, new Set(outcome.refused)));
    return { ...outcome, missed: [...missed, ...outcome.missed] };
  }

  undo(id: ActionId): Promise<Outcome> | undefined {
    return this.wishes.undo(id)?.then(() => STORED, async () => {
      const action = await this.unstored.get(id);
      const undone = action === undefined ? undefined : await this.network.undo(action);
      if (undone !== undefined) void this.sync.hear();
      return undone ?? { ...STORED, refused: [""] };
    });
  }

  /** What could not be done: as the server has it now, with what waits here. */
  async again(view: View, rows: Parameters<MailSource["again"]>[1]): ReturnType<MailSource["again"]> {
    const [now, over] = [await this.network.again(view, rows), await this.wishes.over()];
    return new Map([...now].map(([key, row]) => [key, row === undefined ? undefined : { ...row, latest: over.paint(row.latest), messages: row.messages.map((email) => over.paint(email)) }]));
  }

  async painted(emails: readonly Email[]): Promise<readonly Email[]> {
    const over = await this.wishes.over();
    return emails.map((email) => over.paint(email));
  }

  marks(...[view, rows, onPhone]: Parameters<MailSource["marks"]>): ReturnType<MailSource["marks"]> {
    return onPhone === true ? this.pages.marks(view, rows).catch(() => []) : this.network.marks(view, rows);
  }

  triage<T extends Triage>(said: T): T {
    return this.wishes.triage(said);
  }
}
