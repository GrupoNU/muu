import type { JmapClient } from "@muu/core/api/jmap";
import type { Mailbox } from "@muu/core/mail/types";

import { openCopy } from "../store/copy";
import { KeptFiles, type SealedFiles } from "../store/files";
import type { Keeper } from "../store/keeper";
import { epochOf, Gate, MailSync, type SyncOptions, type SyncStatus } from "../store/sync";
import type { Account, AccountKey } from "./accounts";
import type { ActionId, Acted, MailSource, Outcome } from "./source";
import { KeptReading, type Reading } from "./reading";
import { StoredPages, type Page } from "./storedPages";
import { shownIn, type View } from "./view";

export interface KeptMailsOptions extends Pick<SyncOptions, "isMetered" | "small" | "now" | "timer"> {
  readonly keeper: Pick<Keeper, "openMail" | "eraseMail" | "watchCopies">;
  /**
   * Where the files of messages are kept, and names for them that nobody can guess. Without it,
   * neither they are, nor the text of any message before somebody opens it.
   */
  readonly sealed?: { readonly files: SealedFiles; readonly random: () => string } | undefined;
  /** The app came to the screen, and the rounds heard what there was: the list on it was read before. */
  readonly onHeard?: (key: AccountKey) => void;
}

export interface KeepOptions {
  readonly account: Pick<Account, "key" | "ref">;
  /** With its session open. */
  readonly client: JmapClient;
  /** Where the list reads from without a copy, and where actions go. */
  readonly source: MailSource;
  /** As the server said them last. Without any, the ones on the phone. */
  readonly mailboxes: () => readonly Mailbox[];
}

interface One {
  readonly signInId: string;
  readonly accountId: string;
  readonly sync: MailSync;
  readonly reading: Reading;
}

/**
 * The mail that is kept on the phone, of every account (docs/specs/L2-mobile-store.md §7, §12.1).
 *
 * The only place that makes a {@link MailSync} and that closes it. There is one for each
 * account, because two over one copy would bring back what the other took away; and it ends
 * with what its {@link Keeper} says: a session that is over, an account that is not listed,
 * an order to erase, a person who enters again.
 *
 * **Not in use yet.** A {@link MailStore} is handed one when the stores are switched on.
 */
export class KeptMails {
  private readonly all = new Map<AccountKey, One>();
  private readonly gate = new Gate();
  private front = false;
  private scrolling = false;

  constructor(private readonly options: KeptMailsOptions) {
    options.keeper.watchCopies({
      leaving: (signInId, accountId) => {
        this.close(signInId, accountId);
      },
      erasing: (signInId, accountId) => {
        for (const one of this.all.values()) if (one.signInId === signInId && one.accountId === accountId) one.sync.reset();
      },
    });
  }

  /**
   * The same source, over the copy of the phone. Without the contract of exact changes it is
   * the one that was given: ids would be of days ago, and nobody checks them before an action.
   */
  keep({ account: { key, ref }, client, source, mailboxes }: KeepOptions): MailSource {
    this.drop(key);
    const { currentSession: session } = client;
    if (session === undefined || epochOf(session) === null) return source;
    const { keeper, sealed, onHeard: _onHeard, ...options } = this.options;
    const copy: SyncOptions["copy"] = () => openCopy(keeper, ref.signInId, ref.accountId);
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
    });
    const known = (): readonly Mailbox[] => {
      const said = mailboxes();
      return said.length > 0 ? said : sync.folders;
    };
    const pages = new StoredPages({
      account: key,
      network: source,
      copy,
      covered: (walk) => sync.covered(walk),
      ready: () => sync.ready(),
      mailboxes: known,
      shown: (view, row) => shownIn(view, known(), row),
    });
    sync.setScrolling(this.scrolling);
    this.all.set(key, { signInId: ref.signInId, accountId: ref.accountId, sync, reading: new KeptReading({ ref, sync, copy, client, files }) });
    if (this.front) this.show(key, sync);
    return new KeptSource(source, pages, sync);
  }

  /** The app is on the screen, or not any more. */
  setFront(front: boolean): void {
    if (front === this.front) return;
    this.front = front;
    for (const [key, { sync }] of this.all) {
      if (front) this.show(key, sync);
      else sync.setFront(false);
    }
  }

  private show(key: AccountKey, sync: MailSync): void {
    sync.setFront(true);
    void sync.hear().then((isHeard) => {
      if (isHeard && this.all.get(key)?.sync === sync) this.options.onHeard?.(key);
    });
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
    for (const { sync } of this.all.values()) sync.networkChanged();
  }

  status(key: AccountKey): SyncStatus | undefined {
    return this.all.get(key)?.sync.status;
  }

  /** What was waiting for a connection without a limit. */
  downloadNow(key: AccountKey): void {
    this.all.get(key)?.sync.downloadNow();
  }

  /** Nothing is asked nor written for these any more. Without a sign-in: for nobody. */
  close(signInId?: string, accountId?: string): void {
    for (const [key, one] of this.all) {
      if ((signInId === undefined || one.signInId === signInId) && (accountId === undefined || one.accountId === accountId)) this.drop(key);
    }
  }

  private drop(key: AccountKey): void {
    this.all.get(key)?.sync.close();
    this.all.delete(key);
  }
}

/**
 * Reads from the phone, and acts on the server.
 *
 * What was done here, or announced by the server, is not in the copy until a round heard it:
 * until then a page waits for that round, and if it could not be, it is the server's. S5
 * takes that place: actions wait in `own.db`, and are painted over the rows of the phone.
 */
class KeptSource implements MailSource {
  /** The round that has to end before the copy is read. Undefined: none. */
  private round: Promise<boolean> | undefined;
  /** How many there had been when it could not be. One more, whoever asked for it, has it all. */
  private failedAt: number | undefined;

  constructor(
    private readonly network: MailSource,
    private readonly pages: StoredPages,
    private readonly sync: MailSync,
  ) {}

  heed(): void {
    const round = this.sync.hear();
    this.round = round;
    this.failedAt = undefined;
    void round.then((isHeard) => {
      if (this.round !== round) return;
      if (isHeard) this.round = undefined;
      else this.failedAt = this.sync.rounds;
    });
  }

  async page(...asked: Parameters<MailSource["page"]>): Promise<Page> {
    // The phone does not answer a search yet (S7), and what the server says of one has it all.
    if (asked[0].kind === "search") return this.network.page(...asked);
    // Another one may begin while it waits.
    for (let round = this.round; round !== undefined; round = this.round) {
      if (this.failedAt !== undefined && this.sync.rounds > this.failedAt) this.round = undefined;
      if (this.round === undefined) break;
      if (await round) continue;
      // Not what is on the phone: it would show again what was put away a moment ago.
      if (round === this.round) return this.network.page(...asked);
    }
    return this.pages.page(...asked);
  }

  act(...asked: Parameters<MailSource["act"]>): Acted {
    const acted = this.network.act(...asked);
    return { ...acted, settled: this.heeded(acted.settled) };
  }

  undo(id: ActionId): Promise<Outcome> | undefined {
    const undone = this.network.undo(id);
    return undone === undefined ? undefined : this.heeded(undone);
  }

  /** Before anybody hears of it, and may read the list again. */
  private async heeded(work: Promise<Outcome>): Promise<Outcome> {
    const outcome = await work;
    this.heed();
    return outcome;
  }

  marks(...asked: Parameters<MailSource["marks"]>): ReturnType<MailSource["marks"]> {
    return this.network.marks(...asked);
  }

  /** "As they are now" is a question for the server. */
  again(view: View, rows: Parameters<MailSource["again"]>[1]): ReturnType<MailSource["again"]> {
    return this.network.again(view, rows);
  }
}
