import { Mailroom } from "../accounts/mailroom";
import type { SignIns } from "../accounts/signIns";
import { deskFor } from "../compose/desk";
import { drafts } from "../compose/phoneFiles";
import { Writing } from "../compose/writing";
import type { KeptMails } from "../state/keptMail";
import { MailStore } from "../state/mailStore";

/** The mail of every account, with what the phone keeps of it when it can. Each one tells the other. */
function openStore(signIns: SignIns): { readonly store: MailStore; readonly kept: KeptMails | undefined } {
  const kept = signIns.keepMail({
    onHeard: (key) => void store.reread(key),
    onReport: (key, report) => void store.report(key, report),
    onWaiting: (key) => {
      store.waitingChanged(key);
    },
    onTrouble: (key) => {
      store.copyChanged(key);
    },
  });
  const store = new MailStore(undefined, kept);
  return { store, kept };
}

/**
 * The mail of this phone, once for the life of the app, with its screens or without them.
 *
 * What is done from a notice, with nobody looking, goes through this same one: the same
 * session, renewed once at a time, the same line of each account, and the same drafts. Two of
 * them over one phone would each send what waits (docs/specs/L2-mobile-store.md §12.2).
 */
export class PhoneMail {
  readonly store: MailStore;
  readonly kept: KeptMails | undefined;
  readonly mailroom: Mailroom;
  readonly writing: Writing;
  private loading: Promise<void> | undefined;
  private isReading = false;
  private isOpen = false;
  private users = 0;
  /** One of them is nobody yet: {@link begin} keeps the place of the first who comes. */
  private isKeptOpen = false;
  /** The demonstration has the store. */
  private isLent = false;

  constructor(readonly signIns: SignIns) {
    const { store, kept } = openStore(signIns);
    this.store = store;
    this.kept = kept;
    this.mailroom = new Mailroom(signIns, store);
    this.writing = new Writing(deskFor(store, signIns.drafts ?? drafts));
  }

  /** The accounts of this phone are known. Once, whoever asks: it also finishes what was left halfway. */
  load(): Promise<void> {
    this.loading ??= this.signIns.load().catch((error: unknown) => {
      this.loading = undefined;
      throw error;
    });
    return this.loading;
  }

  /**
   * Opens the accounts as soon as it is known which ones there are, for the screens that are
   * about to come: meanwhile the disk reads the first list. Not for what is done without any.
   */
  begin(): void {
    this.load().then(
      () => {
        if (this.users > 0) return;
        this.isKeptOpen = true;
        this.users = 1;
        this.open();
      },
      // The screens ask again, and say it.
      () => undefined,
    );
  }

  /**
   * Shows the accounts to the store, until what it gives is called. False: the demonstration has
   * it, and nothing of the real mail is to be touched.
   */
  use(): () => void {
    if (!this.isKeptOpen) this.users += 1;
    this.isKeptOpen = false;
    this.open();
    let isDone = false;
    return () => {
      if (isDone) return;
      isDone = true;
      this.users -= 1;
      if (this.users > 0) return;
      this.mailroom.leave();
      this.isOpen = false;
    };
  }

  get isBorrowed(): boolean {
    return this.isLent;
  }

  private open(): void {
    if (this.isOpen || this.isLent) return;
    this.isOpen = true;
    this.mailroom.open();
  }

  lend(): void {
    this.isLent = true;
    this.isOpen = false;
    this.mailroom.leave();
  }

  takeBack(): void {
    this.isLent = false;
    this.store.close();
    if (this.users > 0) this.open();
  }

  /** What was being written goes on. Read from the phone the first time. */
  async write(): Promise<void> {
    if (this.isReading) {
      this.writing.resume();
      return;
    }
    this.isReading = true;
    await this.writing.load(this.signIns.getState().signIns.map(({ id }) => id));
  }
}

const made = new WeakMap<SignIns, PhoneMail>();

/** The one there is for these sign-ins. */
export function phoneMailOf(signIns: SignIns): PhoneMail {
  const known = made.get(signIns) ?? new PhoneMail(signIns);
  made.set(signIns, known);
  return known;
}
