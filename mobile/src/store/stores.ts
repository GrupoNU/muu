/**
 * The folders where the mail of each sign-in lives, and their keys
 * (docs/specs/L2-mobile-store.md §4.1, §5, §6). The phone's are in
 * modules/muu-store; tests have theirs in memory.
 *
 * A call that rejects means that nobody knows. Nothing is decided from it.
 */
export interface Stores {
  /** Without those set aside. Rejects when it cannot say: it never answers "none" for that. */
  stores(): Promise<string[]>;
  create(name: string, server: string, address: string): Promise<void>;
  open(name: string): Promise<OpenedStore>;
  /** Makes the keys of an account the first time. Rejects for one that was of another address. */
  account(name: string, id: string, address: string): Promise<AccountStore>;
  /** Whether there is anything of an account besides its copy. */
  isWritten(name: string, id: string): Promise<boolean>;
  /** The downloaded copy, of one account or of all of them. */
  eraseCopy(name: string, id: string | null): Promise<void>;
  /** A file of 4 MB next to `own.db`, that is there only to be deleted when the disk is full (§10.2). */
  keepReserve(name: string, id: string): Promise<void>;
  /**
   * Deletes the files that messages brought, of every account, and with an account its reserve.
   * True when something went.
   */
  makeRoom(name: string | null, id: string | null): Promise<boolean>;

  /** A store, or one account of it. Its name there, or null when there was nothing to keep. */
  setAside(name: string, id: string | null, reason: AsideReason): Promise<string | null>;
  asides(): Promise<Aside[]>;
  /** Its keys and its folders, where they are now. For whoever has a right to see it: that is not looked at here. */
  openAside(name: string): Promise<OpenedStore>;
  /** Those that were of that address at that server. */
  asidesOf(server: string, address: string): Promise<string[]>;
  note(name: string, shown: number, days: number, lastDay: number, overdue: number): Promise<void>;

  /** What an order reaches. `others` are the stores of the other sign-ins, that it never does. */
  targets(store: string | null, server: string, address: string, others: string[]): Promise<Targets>;
  /**
   * Resolves when the order is on the disk. From then on it is carried out, also by the next
   * process. It has a server and an address when its targets could not be looked for: then it
   * is not over until what was set aside of them is found and erased too.
   */
  order(reason: OrderReason, stores: string[], asides: string[], server: string | null, address: string | null): Promise<string>;
  /** True when it looked and nothing is left. */
  carryOut(stores: string[], asides: string[]): Promise<boolean>;
  orders(): Promise<Order[]>;
  /** The record is gone too. False, and it stays, while something is left. */
  finish(id: string): Promise<boolean>;
  forgetUnusedKeys(): Promise<void>;
}

export interface AccountStore {
  readonly id: string;
  readonly address: string;
  readonly folder: string;
  /** Keys, in hexadecimal: the downloaded copy, what is the person's, attachments. */
  readonly mail: string;
  readonly own: string;
  readonly files: string;
}

export type OpenedStore =
  | { readonly status: "open"; readonly server: string; readonly address: string; readonly accounts: readonly AccountStore[] }
  /** `lost`: its key is not there, twice. It may come back. */
  | { readonly status: "absent" | "lost" | "erasing" };

export type AsideReason = "noRecord" | "keyLost" | "notListed" | "otherAddress" | "enteredAgain" | "damaged";
export type OrderReason = "wipe" | "removed" | "ended";

export interface Aside {
  readonly name: string;
  readonly reason: string;
  /** The store it was in, or was. */
  readonly store: string;
  /** When it was set aside, and when somebody was told for the first time (0: nobody yet). */
  readonly since: number;
  readonly shown: number;
  /** Days on which the app was opened after telling, and the last one counted. */
  readonly days: number;
  readonly lastDay: number;
  /** The first day on which it was found to be there for too long. 0: it was not. */
  readonly overdue: number;
}

export interface Targets {
  readonly stores: string[];
  readonly asides: string[];
}

export interface Order extends Targets {
  readonly id: string;
  readonly reason: string;
}
