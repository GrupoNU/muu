import { JmapClient } from "@muu/core/api/jmap";
import { ApiError, apiErrorFromThrown, type ApiErrorKind } from "@muu/core/api/errors";
import { isTemporary, pause, pauseBeforeReopening, type Pause } from "@muu/core/api/patience";
import { fetchBranding, type Branding } from "@muu/core/branding/branding";
import { fetchMailboxes, MailApiError } from "@muu/core/mail/api";
import { isLabelKeyword } from "@muu/core/mail/labels";
import {
  deriveLabels,
  metadataFromPrefs,
  type Label,
} from "@muu/core/mail/labelStore";
import {
  DEFAULT_PREFS,
  fetchPrefs,
  savePrefs,
  sessionHasPrefs,
  type AutoAdvance,
  type FolderVisibility,
  type ImagesPolicy,
  type Prefs,
  type SignaturePrefs,
} from "@muu/core/mail/prefs";
import { fetchScheduled } from "@muu/core/mail/scheduled";
import { fetchMutedThreadIds, fetchSnoozes, sessionHasTriage, snoozeMailboxName } from "@muu/core/mail/triage";
import { refusalFor } from "@muu/core/mail/search";
import { searchesFiltersAlone } from "@muu/core/mail/searchFilter";
import type { SearchSnippet } from "@muu/core/mail/snippet";
import type { Email, Mailbox } from "@muu/core/mail/types";
import { fetchUnsent, type UnsentMessage } from "@muu/core/mail/unsent";
import { deletionOf, gathered, wishesFor, withoutNames, withWish, type Folders, type Verb, type Wish } from "@muu/core/mail/wishes";
import { fetchIdentities, type Identity } from "@muu/core/mail/write";

import type { Reach } from "../compose/writing";
import { within } from "../store/limit";
import type { Report, WishesStatus } from "../store/wishes";

import {
  accountKey,
  accountsOf,
  type Account,
  type AccountBrand,
  type AccountKey,
  type AccountRef,
  type SignIn,
  type Trouble,
} from "./accounts";
import { NetworkReading, type Reading } from "./reading";
import { compareRows, type Row } from "./rows";
import type { CopyTrouble, KeptMails } from "./keptMail";
import { PhoneFailed, together, type OnPhone } from "./foundHere";
import type { SearchView } from "./search";
import { NetworkSource, type ActionId, type Known, type MailSource, type Outcome, type Page } from "./source";
import { INBOX, mailboxOf, sameView, shownIn, type View } from "./view";

/** How a sign-in reaches its server. The demonstration hands in its own. */
export interface Connection {
  readonly signIn: SignIn;
  readonly fetchImpl: typeof fetch;
  /** Sent as a bearer credential. Without it, `fetchImpl` signs each request itself. */
  readonly token?: string;
  /** For what needs no session, such as the brand. Default: `fetchImpl`. */
  readonly publicFetch?: typeof fetch;
  /** The accounts as they were last seen, to show before the server answers. */
  readonly known?: readonly Account[];
  /** The server announces changes, and it is worth listening. */
  readonly live?: boolean;
  /** Told what the server says the accounts are. */
  readonly onAccounts?: (accounts: readonly Account[]) => void;
  /** What the brand document cannot carry: the drawing of an invented logo. */
  readonly glyph?: AccountBrand["glyph"];
}

/** What is known about one account's folders and labels. */
export interface AccountMail {
  readonly mailboxes: readonly Mailbox[];
  readonly labels: readonly Label[];
  readonly snoozeMailboxName: string | undefined;
  readonly scheduled: number;
  /** The person's name, as their mail is signed; the address when unknown. */
  readonly ownName: string;
  /** Whether images from outside are shown at once, or when the person asks. */
  readonly imagesPolicy: ImagesPolicy;
  /** The addresses it can write from. Undefined: the server did not say, and nothing can be sent yet. */
  readonly identities: readonly Identity[] | undefined;
  /** The ones that it said the last time, kept on the phone: to write with them, and not to send. See {@link identitiesOf}. */
  readonly lastIdentities?: readonly Identity[] | undefined;
  /** The signatures the person chose, for new messages and for answers. */
  readonly signatures: SignaturePrefs;
  /** For how long a message can be called back. The server holds it. */
  readonly undoSeconds: number;
  /** Where the reader goes when what it shows leaves. */
  readonly autoAdvance: AutoAdvance;
  /** The keys of an external keyboard do things. */
  readonly shortcuts: boolean;
  readonly folderVisibility: Readonly<Record<string, FolderVisibility>>;
  /** The server can snooze and mute. */
  readonly triage: boolean;
  /** The conversations that are muted, by their id. */
  readonly muted: readonly string[];
  /** When each snoozed message comes back, by its id. */
  readonly snoozes: Readonly<Record<string, string>>;
  /** What did not leave, or may not have. */
  readonly unsent: readonly UnsentMessage[];
}

/** What the bar at the bottom says: something was done, and how to take it back. */
export interface UndoOffer {
  readonly id: number;
  readonly verb: Verb;
  /** Where a move went, by the name of its folder on the server. */
  readonly folder?: Mailbox | undefined;
  /** Those it was done to, once the server has said it. */
  readonly conversations: number;
  readonly messages: number;
  readonly reversible: boolean;
}

/** What the bar says when it did not go well. Apart from the offer, that may be of a newer action. */
export interface Failure {
  readonly id: number;
  /** "unknown": nobody answered, and it may have been done. */
  readonly kind: "refused" | "partly" | "folderGone" | "unknown";
  /** It was the way back that failed. */
  readonly undoing: boolean;
  /** Messages. */
  readonly done: number;
  readonly refused: number;
  /** The list has what the server says now of what was acted on. */
  readonly readAgain: boolean;
}

/** Something that was done here, and nobody took back. */
export interface Act {
  readonly id: number;
  readonly wishes: Readonly<Record<AccountKey, readonly Wish[]>>;
  /** Its server did not answer yet. */
  readonly pending: boolean;
}

export interface ListState {
  readonly status: "loading" | "ready" | "failed";
  readonly rows: readonly Row[];
  /** There are older conversations to ask for. */
  readonly more: boolean;
  readonly refreshing: boolean;
  readonly error?: ApiErrorKind | undefined;
  /** It failed because the server does not answer questions like this one: asking again is no use. */
  readonly refused?: boolean;
  /** A search that a server did not answer: what the phone looked through instead. */
  readonly onPhone?: OnPhone | undefined;
  /** It failed, and not because of the network: the phone could not read what it keeps. */
  readonly isPhoneBroken?: boolean;
  /** Of several accounts, the servers of the others did. */
  readonly isPartlyOnPhone?: boolean;
}

export interface MailState {
  /** False until the accounts are known. */
  readonly ready: boolean;
  readonly startError?: ApiErrorKind | undefined;
  readonly accounts: readonly Account[];
  readonly active: AccountKey | undefined;
  readonly mail: Readonly<Record<AccountKey, AccountMail>>;
  /** By sign-in. One in trouble does not hold up the others. */
  readonly trouble: Readonly<Record<string, Trouble>>;
  readonly view: View;
  readonly list: ListState;
  readonly selection: ReadonlySet<string>;
  /**
   * While there is a search on the list: everything as it was before it. The first
   * screen, that is under the search, goes on drawing that, and has nothing to draw
   * again when it is back in front.
   */
  readonly behind?: MailState | undefined;
  /** The words that were found, by {@link markKey}. */
  readonly marks: Readonly<Record<string, SearchSnippet>>;
  readonly undo?: UndoOffer | undefined;
  readonly failure?: Failure | undefined;
  /** What was done lately, oldest first: for a screen that read its mail before. */
  readonly acts: readonly Act[];
  /** What was done here and is not on its server yet, and why. Without an entry, or with zero, nothing that has to be said. */
  readonly waiting: Readonly<Record<AccountKey, WishesStatus>>;
  /** What the person has to know of the copy that the phone keeps of an account. Without an entry, nothing. */
  readonly copies: Readonly<Record<AccountKey, CopyTrouble>>;
  /** How many actions did not go well: a screen with mail of its own reads it again. */
  readonly failedAction: number;
}

/** A verb that needs nothing else said. */
export type PlainVerb = Exclude<Verb, { readonly to: string } | { readonly set: unknown } | { readonly until: string }>["kind"];
export type Action = PlainVerb | Verb;

export const PAGE_SIZE = 40;

const LOADING: ListState = { status: "loading", rows: [], more: false, refreshing: false };
const NO_SELECTION: ReadonlySet<string> = new Set();
const NO_MARKS: MailState["marks"] = {};

/** Two servers may use the same id for a message. */
export const markKey = (account: AccountKey, emailId: string): string => `${account}/${emailId}`;

export interface AccountRuntime {
  readonly account: Account;
  readonly client: JmapClient;
  readonly fetchImpl: typeof fetch;
  readonly live: boolean;
  /** Where its list comes from and its actions go. */
  readonly source: MailSource;
}

/** What an action does to one conversation. */
interface Job {
  readonly account: AccountKey;
  readonly wishes: readonly Wish[];
  /** Its messages, as the person saw them. */
  readonly before: readonly Email[];
}
type Run = Outcome & { readonly account: AccountKey };

/** What it takes to put back the last action. */
interface Way {
  readonly id: number;
  readonly runs: readonly { readonly account: AccountKey; readonly action: ActionId }[];
  readonly rows: readonly Row[];
  readonly place: Place;
}
type Place = Pick<MailState, "view" | "active">;

/** What a search has under it, to put it back. */
interface Behind {
  readonly pages: Map<AccountKey, Page>;
  /** What was done until then is painted on them already. */
  readonly acts: number;
  /** It was there whole, and nothing was taken back since: it only has to be brought up to date. */
  whole: boolean;
}

/** What the list of a search waits for its marks, when it is the phone that makes them. */
const MARKING_MS = 150;

/** Acts that are remembered for a reader that is open. */
const ACTS = 200;

/**
 * The state behind every screen.
 *
 * It holds no transport of its own: each sign-in brings one, and everything
 * is asked through the JMAP client of @muu/core. The list and the actions go
 * through {@link MailSource}: epic M6 puts a local database behind it, and the
 * shape of {@link MailState} is what stays.
 */
export class MailStore {
  private state: MailState = {
    ready: false,
    accounts: [],
    active: undefined,
    mail: {},
    trouble: {},
    view: INBOX,
    list: LOADING,
    selection: NO_SELECTION,
    marks: NO_MARKS,
    acts: [],
    waiting: {},
    copies: {},
    failedAction: 0,
  };
  private readonly listeners = new Set<() => void>();
  private readonly runtimes = new Map<AccountKey, AccountRuntime>();
  private pages = new Map<AccountKey, Page>();
  /** Each list request takes a number; an answer to an old one is dropped. */
  private listRequest = 0;
  /** The request whose next page is on its way. */
  private loadingMore: number | undefined;
  private behind: Behind | undefined;
  private searched: SearchView | undefined;
  private actCount = 0;
  private connections = new Map<string, Connection>();
  private readonly retries = new Map<string, { readonly timer: ReturnType<typeof setTimeout> | undefined; readonly tries: number }>();
  /** Changes on their way to a server. News from it waits for them. */
  private writing = 0;
  private news = new Set<AccountKey>();
  private uncounted = new Set<AccountKey>();
  /** The phone heard something of these while something was being done. */
  private unread = new Set<AccountKey>();
  private way: Way | undefined;

  /**
   * `wait`: how to let time go by before asking again. `kept`: the mail kept on the phone, for
   * the list to read from there. MailProvider hands it, on a phone that can.
   */
  constructor(
    private readonly wait: Pause = pause,
    private readonly kept?: Pick<KeptMails, "keep" | "close" | "reading" | "setScrolling" | "recall" | "remember" | "waiting" | "settleHeld" | "saw" | "trouble" | "keepAgain" | "status">,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): MailState => this.state;

  private patch(change: Partial<MailState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  /**
   * Opens every sign-in, then the first account's inbox.
   *
   * Accounts that are already known are on screen from the start, and each
   * sign-in opens on its own: a server that does not answer holds up nobody
   * else's mail. Without any, there is nothing to show until all have answered.
   */
  async start(connections: readonly Connection[]): Promise<void> {
    this.close();
    this.connections = new Map(connections.map((connection) => [connection.signIn.id, connection]));
    const known = connections.flatMap((connection) => connection.known ?? []);
    this.patch({
      ready: known.length > 0,
      startError: undefined,
      accounts: known,
      active: known[0]?.key,
      mail: {},
      trouble: {},
      view: INBOX,
      list: LOADING,
      selection: NO_SELECTION,
      undo: undefined,
      acts: [],
      waiting: {},
      copies: {},
    });
    if (known.length > 0) {
      await Promise.all(connections.flatMap((connection) => [this.showKept(connection), this.open([connection])]));
    } else {
      await this.open(connections);
    }
  }

  /** Forgets everything in memory. */
  close(): void {
    for (const { timer } of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.kept?.close();
    this.connections.clear();
    this.runtimes.clear();
    this.pages.clear();
    this.news.clear();
    this.unread.clear();
    this.way = undefined;
    this.behind = undefined;
    this.listRequest += 1;
    this.patch({ behind: undefined, marks: NO_MARKS, view: INBOX, ready: false, accounts: [], active: undefined, mail: {}, trouble: {}, list: LOADING, undo: undefined, failure: undefined, acts: [], waiting: {}, copies: {}, selection: NO_SELECTION });
  }

  /** Adds one sign-in to the others, and shows its inbox. */
  async add(connection: Connection, replacing?: string): Promise<void> {
    const before = [...this.connections.values()].filter(({ signIn }) => signIn.id !== connection.signIn.id);
    const at = before.findIndex(({ signIn }) => signIn.id === replacing);
    if (at < 0) before.push(connection);
    else before.splice(at, 1, connection);
    if (replacing !== undefined) this.forget(replacing);
    this.connections = new Map(before.map((item) => [item.signIn.id, item]));
    await this.open([connection]);
    const isMine = (account: Account): boolean => account.ref.signInId === connection.signIn.id;
    // Its server did not answer. The account is there all the same, as when the app starts, and says so until it opens.
    if (!this.state.accounts.some(isMine) && this.connections.get(connection.signIn.id) === connection) {
      const accounts = [...this.connections.values()].flatMap(({ signIn, known = [] }) =>
        signIn.id === connection.signIn.id ? known : this.state.accounts.filter(({ ref }) => ref.signInId === signIn.id),
      );
      this.patch({ ready: accounts.length > 0, accounts });
    }
    const mine = this.state.accounts.find(isMine);
    if (mine !== undefined) await this.switchAccount(mine.key);
  }

  /** Takes a sign-in and its mail out of memory. */
  drop(signInId: string): void {
    this.connections.delete(signInId);
    this.forget(signInId);
    const accounts = this.state.accounts.filter((account) => account.ref.signInId !== signInId);
    const { [signInId]: _gone, ...trouble } = this.state.trouble;
    const active = accounts.some(({ key }) => key === this.state.active) ? this.state.active : accounts[0]?.key;
    this.patch({ accounts, trouble, ready: accounts.length > 0 });
    if (active !== undefined && active !== this.state.active) void this.switchAccount(active);
    else this.patch({ active });
  }

  /** The mail of a sign-in, and what could bring it back, out of memory. */
  private forget(signInId: string): void {
    this.uncover();
    clearTimeout(this.retries.get(signInId)?.timer);
    this.retries.delete(signInId);
    this.kept?.close(signInId);
    const gone = new Set<string>();
    for (const [key, { account }] of this.runtimes) {
      if (account.ref.signInId !== signInId) continue;
      this.runtimes.delete(key);
      this.pages.delete(key);
      this.news.delete(key);
      gone.add(key);
    }
    const [mail, waiting, copies] = [this.state.mail, this.state.waiting, this.state.copies].map((all) => Object.fromEntries(Object.entries(all).filter(([key]) => !gone.has(key)))) as [MailState["mail"], MailState["waiting"], MailState["copies"]];
    // An undo may hold rows of this mail. The offer goes with it.
    this.way = undefined;
    this.listRequest += 1;
    this.patch({ mail, waiting, copies, undo: undefined, selection: NO_SELECTION });
    if (this.pages.size > 0) this.publish();
    else this.patch({ list: LOADING });
  }

  /**
   * What stands between a sign-in and its mail, or nothing any more. A session
   * that ended takes its mail off the screen; `erase` takes it out of memory.
   */
  setTrouble(signInId: string, trouble: Trouble | undefined, erase = false): void {
    if (!this.connections.has(signInId)) return;
    if (erase) this.forget(signInId);
    const { [signInId]: _before, ...others } = this.state.trouble;
    this.patch({ trouble: trouble === undefined ? others : { ...others, [signInId]: trouble } });
    if (trouble === undefined || trouble.kind === "unreachable") return;
    // Off every list, also the one with all the inboxes and what a search found.
    this.uncover();
    let left = false;
    for (const [key, { account }] of this.runtimes) {
      if (account.ref.signInId === signInId) left = this.pages.delete(key) || left;
    }
    if (left && this.state.list.status === "ready") this.publish();
  }

  troubleOf(account: Account | undefined): Trouble | undefined {
    return account === undefined ? undefined : this.state.trouble[account.ref.signInId];
  }

  /** Tries again to open what could not be: the person asked, or the network is back. */
  async reopen(signInId?: string): Promise<void> {
    const waiting = [...this.connections.values()].filter(({ signIn: { id } }) => {
      const kind = this.state.trouble[id]?.kind;
      return (signInId === undefined || id === signInId) && kind !== undefined && kind !== "ended";
    });
    await Promise.all(waiting.map((connection) => this.open([connection])));
  }

  /** Opens sign-ins together and lets in the accounts of those that answered. */
  private async open(connections: readonly Connection[]): Promise<void> {
    const opened = await Promise.all(connections.map((connection) => this.openOne(connection)));
    const runtimes = opened.flat();
    if (runtimes.length === 0) {
      if (this.state.accounts.length === 0) {
        const trouble = connections.map(({ signIn }) => this.state.trouble[signIn.id]);
        const first = trouble.find((item) => item?.kind === "unreachable");
        this.patch({ ready: false, startError: first?.kind === "unreachable" ? first.error : "unknown" });
      }
      return;
    }
    for (const runtime of runtimes) this.runtimes.set(runtime.account.key, runtime);
    // The way back of what was done through the connection before went with it, unless it is on the phone.
    const { way } = this;
    if (way?.runs.some(({ account }) => runtimes.some(({ account: { key }, source }) => key === account && source.isKept !== true)) === true) this.dismissUndo(way.id);
    const mail = Object.fromEntries(runtimes.map(({ account, mail: folders }) => [account.key, folders]));
    // In the order of the sign-ins, whichever answered first.
    const accounts = [...this.connections.keys()].flatMap((id) => {
      const live = [...this.runtimes.values()].filter(({ account }) => account.ref.signInId === id);
      return live.length > 0
        ? live.map(({ account }) => account)
        : this.state.accounts.filter((account) => account.ref.signInId === id);
    });
    const active = this.stillActive(accounts);
    this.patch({ ready: true, startError: undefined, accounts, active, mail: { ...this.state.mail, ...mail } });
    for (const { account } of runtimes) this.waitingChanged(account.key);
    const { view } = this.state;
    if (view.kind === "allInboxes" || (view.kind === "search" && view.everyAccount) || runtimes.some(({ account }) => account.key === active)) {
      await this.reload();
    }
  }

  /** The mail that is on the phone of accounts that are known: before their server answers, or without one. */
  private async showKept(connection: Connection): Promise<void> {
    const { kept } = this;
    const { signIn, known = [], fetchImpl, token } = connection;
    if (kept === undefined || signIn.status === "revoked") return;
    await Promise.all(
      known.map(async (account) => {
        const { key, ref } = account;
        const client = new JmapClient(token === undefined ? undefined : { token }, { baseUrl: signIn.server, fetchImpl });
        const network = new NetworkSource(key, client, ref.accountId, () => this.known(key), this.wait);
        const source = kept.keep({ account, client, source: network, known: () => this.known(key) });
        const mail = await kept.recall(key).catch(() => undefined);
        // Its server was faster, or it is not here any more.
        if (this.runtimes.has(key) || this.connections.get(signIn.id) !== connection) return;
        if (mail === undefined) {
          kept.close(signIn.id, ref.accountId);
          return;
        }
        // Until its session opens nothing can be sent from it, nor its news be heard.
        this.runtimes.set(key, { account, client, fetchImpl, live: false, source });
        this.patch({ mail: { ...this.state.mail, [key]: { ...NOTHING_KNOWN, ownName: account.address, ...mail.about, mailboxes: mail.mailboxes } } });
        this.waitingChanged(key);
        if (this.state.view.kind === "allInboxes" || key === this.state.active) await this.reload();
      }),
    );
  }

  /**
   * The active account among these. The one of a sign-in nobody had opened yet
   * gets its real id only now, and is still the one the person is looking at.
   */
  private stillActive(accounts: readonly Account[]): AccountKey | undefined {
    if (accounts.some(({ key }) => key === this.state.active)) return this.state.active;
    const before = this.state.accounts.find(({ key }) => key === this.state.active)?.ref.signInId;
    return (accounts.find(({ ref }) => ref.signInId === before) ?? accounts[0])?.key;
  }

  private async openOne(connection: Connection): Promise<(AccountRuntime & { readonly mail: AccountMail })[]> {
    const { signIn, fetchImpl, token, glyph, publicFetch = fetchImpl, onAccounts } = connection;
    if (signIn.status === "revoked") return [];
    const { id, server } = signIn;
    const current = (): boolean => this.connections.get(id) === connection;
    if (this.state.trouble[id]?.kind === "blocked" || this.state.trouble[id]?.kind === "clock") {
      // Asking again: what it said last time is no answer to this one.
      this.setTrouble(id, undefined);
    }
    try {
      const client = new JmapClient(token === undefined ? undefined : { token }, { baseUrl: server, fetchImpl });
      const [session, brand] = await Promise.all([
        client.fetchSession(),
        // Public, and optional: a server without a brand is shown by its initials.
        fetchBranding({ fetchImpl: publicFetch, endpoint: `${server}/branding` }),
      ]);
      const before = connection.known?.[0];
      const lost = brand.isDefault && before !== undefined;
      const accounts = accountsOf(signIn, session, {
        ...(brand.isDefault ? {} : { name: brand.name }),
        primary: brand.colors.primary,
        onPrimary: brand.colors.onPrimary,
        glyph,
        ...pictureOf(server, brand),
        ...(brand.supportUrl === "" ? {} : { support: brand.supportUrl }),
        // The default brand is also what a request that failed looks like.
        ...(lost ? { ...before.brand, name: before.name } : {}),
      });
      const opened = await Promise.all(
        accounts.map(async (account) => {
          const source = new NetworkSource(account.key, client, account.ref.accountId, () => this.known(account.key), this.wait);
          const runtime = { account, client, fetchImpl, live: connection.live === true, source };
          return { ...runtime, mail: await loadAccountMail(runtime) };
        }),
      );
      if (!current()) return [];
      this.retries.delete(id);
      this.setTrouble(id, undefined);
      onAccounts?.(accounts);
      // Most often nothing changed since the last time, and what is drawn already stays.
      const runtimes = opened.map((runtime) => ({
        ...runtime,
        account: same(this.state.accounts.find(({ key }) => key === runtime.account.key), runtime.account),
        mail: { ...runtime.mail, labels: same(this.state.mail[runtime.account.key]?.labels, runtime.mail.labels) },
      }));
      const { kept } = this;
      if (kept === undefined) return runtimes;
      // Only now that it stays: what is kept is asked for until somebody says that it ends.
      return runtimes.map((runtime) => {
        const { account, mail } = runtime;
        const source = kept.keep({ account, client, source: runtime.source, known: () => this.known(account.key) });
        kept.remember(account.key, aboutOf(mail, this.state.mail[account.key]));
        return { ...runtime, source, mail: source.triage?.(mail) ?? mail };
      });
    } catch (thrown) {
      if (!current()) return [];
      const error = apiErrorFromThrown(thrown);
      // The session itself may have said more, on its way here.
      const said = this.state.trouble[id]?.kind;
      if (said === undefined || said === "unreachable") {
        this.setTrouble(id, { kind: "unreachable", error: error.kind });
        this.retryLater(id, error);
      }
      return [];
    }
  }

  private retryLater(id: string, error: ApiError): void {
    if (!isTemporary(error)) return;
    const before = this.retries.get(id);
    clearTimeout(before?.timer);
    const tries = (before?.tries ?? -1) + 1;
    const timer = setTimeout(() => void this.reopen(id), pauseBeforeReopening(error, tries));
    this.retries.set(id, { timer, tries });
  }

  /** The accounts whose server announces changes. */
  liveAccounts(): readonly AccountRuntime[] {
    return [...this.runtimes.values()].filter(
      ({ live, account }) => live && this.state.trouble[account.ref.signInId] === undefined,
    );
  }

  /**
   * Something changed on the server. The top of the list and the folders are
   * asked for again, and the person's place in the list stays.
   */
  async hear(key: AccountKey): Promise<void> {
    this.news.add(key);
    if (this.writing > 0) return;
    const news = this.news;
    this.news = new Set();
    const heard = [...news].flatMap((one) => this.runtimes.get(one) ?? []);
    // What is on the phone is read once a round brought the news to it (reread).
    await Promise.all([
      this.readTops(heard.filter(({ source }) => source.isKept !== true)),
      ...heard.map(async (runtime) => {
        await runtime.source.heed?.();
        if (runtime.source.isStuck === true) await this.readTops([runtime]);
      }),
    ]);
  }

  /** The mail kept on the phone has news, that it already heard: what is on the screen was read before. */
  async reread(key: AccountKey): Promise<void> {
    const runtime = this.runtimes.get(key);
    if (runtime === undefined) return;
    // Not while something is on its way: it ends in a moment.
    if (this.writing > 0) this.unread.add(key);
    else await this.readTops([runtime]);
  }

  /** What waits for its server is not the same, as {@link KeptMails} says. */
  waitingChanged(key: AccountKey): void {
    const status = this.kept?.waiting(key);
    if (status === undefined || !this.runtimes.has(key)) return;
    const waiting = same(this.state.waiting[key], status);
    if (waiting !== this.state.waiting[key]) this.patch({ waiting: { ...this.state.waiting, [key]: waiting } });
    const mail = this.state.mail[key];
    if (mail !== undefined) this.patchMail(key, { ...this.runtimes.get(key)?.source.triage?.({ muted: mail.muted, snoozes: mail.snoozes }) });
  }

  /** The copy of an account has another trouble, or none, as {@link KeptMails} says. */
  copyChanged(key: AccountKey): void {
    const { [key]: _before, ...others } = this.state.copies;
    const trouble = this.kept?.trouble(key);
    this.patch({ copies: trouble === undefined ? others : { ...others, [key]: trouble } });
  }

  /**
   * Whether the phone keeps the mail of an account. `filling`: it is being brought. `none`: this
   * phone, or the server of that account, cannot; and the demonstration does not.
   */
  copyOf(key: AccountKey): CopyTrouble | "kept" | "filling" | "none" {
    const status = this.kept?.status(key);
    if (status === undefined || status.oldServer) return "none";
    return this.kept?.trouble(key) ?? (status.phase === "equal" ? "kept" : "filling");
  }

  /** The person asks for the mail to be kept again, although its copy was damaged so many times. */
  async keepAgain(key: AccountKey): Promise<void> {
    await this.kept?.keepAgain(key);
  }

  /** The accounts whose mail is on the screen, or under it. */
  shownAccounts(): ReadonlySet<AccountKey> {
    return new Set([this.state.view, ...(this.state.behind === undefined ? [] : [this.state.behind.view])].flatMap((view) => this.activeRuntimes(view).map(({ account }) => account.key)));
  }

  /** Something that was stored did not go well, maybe another day. */
  async report(key: AccountKey, { refused, done, folderGone, unknown, undoing, nothingOf }: Report): Promise<void> {
    const { way } = this;
    if (way?.runs.every(({ account, action }) => account === key && nothingOf.includes(action)) === true) this.dismissUndo(way.id);
    // The screen has what the phone has, that now is without it.
    this.fail(unknown ? "unknown" : folderGone ? "folderGone" : done > 0 ? "partly" : "refused", { done, refused, undoing, readAgain: true });
    await this.reread(key);
  }

  /** What is not sent without asking: the person says whether it is done now. */
  async settleHeld(key: AccountKey, isWanted: boolean): Promise<void> {
    await this.kept?.settleHeld(key, isWanted);
    await this.reread(key);
  }

  /** The person had this in front of them, and says so. */
  async saw(key: AccountKey, one: WishesStatus["wrong"][number]): Promise<void> {
    await this.kept?.saw(key, one);
  }

  /** How many messages of a sign-in have something that was done here and its server does not have. It would go with it. */
  unsentOf(signInId: string): number {
    return this.state.accounts.filter(({ ref }) => ref.signInId === signInId).reduce((sum, { key }) => sum + (this.state.waiting[key]?.unsent ?? 0), 0);
  }

  /** Messages that were read from somewhere else, with what was done here and their server does not have. */
  async withWaiting(key: AccountKey, emails: readonly Email[]): Promise<readonly Email[]> {
    return (await this.runtimes.get(key)?.source.painted?.(emails)) ?? emails;
  }

  private async readTops(heard: readonly AccountRuntime[]): Promise<void> {
    const request = this.listRequest;
    const { view } = this.state;
    await this.reloadFolders(heard);
    await Promise.all(
      heard
        .filter((runtime) => this.activeRuntimes(view).includes(runtime))
        .map(async (runtime) => {
          // What the phone found is read there again: the server's is another list, and nobody asked for it.
          const isOnPhone = this.pages.get(runtime.account.key)?.onPhone !== undefined;
          const top = await this.fetchPage(runtime, view, undefined, isOnPhone).catch(() => undefined);
          const before = this.pages.get(runtime.account.key);
          // A list that changed meanwhile has asked for itself.
          if (top === undefined || request !== this.listRequest || this.writing > 0) return;
          const kept = view.kind === "search" && before !== undefined ? await this.stillThere(runtime, view, before, top) : [];
          if (request !== this.listRequest || this.writing > 0) return;
          const next = before === undefined ? top : keepingSame(before, withNewTop(before, top));
          this.pages.set(runtime.account.key, kept.length === 0 ? next : { ...next, rows: [...next.rows, ...kept].sort(compareRows) });
          this.publish();
          const known = new Set(before?.rows.map(({ key }) => key));
          void this.mark(runtime, view, { ...top, rows: top.rows.filter(({ key }) => !known.has(key)) }, request);
        }),
    );
  }

  /** Where the reader has the messages of an account from. Undefined: there is no way to have them. */
  reading(key: AccountKey): Reading | undefined {
    const kept = this.kept?.reading(key);
    const trouble = kept === undefined ? undefined : this.state.trouble[kept.ref.signInId]?.kind;
    // A session that ended shows nothing of what it left on the phone.
    if (kept !== undefined && (trouble === undefined || trouble === "unreachable")) return kept;
    const runtime = this.runtimes.get(key);
    return runtime === undefined ? undefined : new NetworkReading(runtime.account.ref, runtime.client);
  }

  /** Somebody is moving the list, or not any more. */
  setScrolling(scrolling: boolean): void {
    this.kept?.setScrolling(scrolling);
  }

  /**
   * Results that a search would not give any more, and are where they were looked for.
   * One that was unread and was just opened stays under the finger of who is reading.
   */
  private async stillThere({ source }: AccountRuntime, view: View, before: Page, top: Page): Promise<readonly Row[]> {
    const merged = new Set(withNewTop(before, top).rows.map(({ key }) => key));
    const missing = before.rows.filter(({ key }) => !merged.has(key));
    if (missing.length === 0) return [];
    // Nobody answered: they were there a moment ago.
    const now = await source.again(view, missing).catch(() => undefined);
    return now === undefined ? missing : missing.flatMap((row) => same(row, now.get(row.key)) ?? []);
  }

  client(key: AccountKey): JmapClient | undefined {
    return this.runtimes.get(key)?.client;
  }

  /** What sending needs of one account, by its full name. Undefined while it cannot be used. */
  reach(ref: AccountRef): Reach | undefined {
    const key = accountKey(ref);
    const runtime = this.runtimes.get(key);
    const mail = this.state.mail[key];
    const trouble = this.state.trouble[ref.signInId]?.kind;
    if (runtime === undefined || mail?.identities === undefined) return undefined;
    if (trouble !== undefined && trouble !== "unreachable") return undefined;
    const { client, fetchImpl, account } = runtime;
    const { mailboxes, identities, undoSeconds } = mail;
    return { client, fetchImpl, readOnly: account.readOnly, mailboxes, identities, undoSeconds };
  }

  account(key: AccountKey | undefined): Account | undefined {
    if (key === undefined) return undefined;
    // Before its server answers, an account whose mail is on the phone can be read.
    return this.runtimes.get(key)?.account ?? (this.reading(key) === undefined ? undefined : this.state.accounts.find((account) => account.key === key));
  }

  /** A preference of the account, and so also of the webmail. True when the server took it. */
  async setPreference(key: AccountKey, change: Partial<Preferences>): Promise<boolean> {
    const runtime = this.runtimes.get(key);
    const before = this.state.mail[key];
    if (runtime === undefined || before === undefined) return false;
    this.patchMail(key, shown(change));
    try {
      await savePrefs(runtime.client, runtime.account.ref.accountId, change);
      return true;
    } catch {
      const { imagesPolicy, autoAdvance, undoSeconds, shortcuts } = before;
      this.patchMail(key, { imagesPolicy, autoAdvance, undoSeconds, shortcuts });
      return false;
    }
  }

  private patchMail(key: AccountKey, change: Partial<AccountMail>): void {
    const mail = this.state.mail[key];
    if (mail !== undefined) this.patch({ mail: { ...this.state.mail, [key]: { ...mail, ...change } } });
  }

  /** What an action needs to know of its account, as it is now. */
  private known(key: AccountKey): Known {
    const mail = this.state.mail[key];
    return {
      mailboxes: mail?.mailboxes ?? [],
      snoozed: mail === undefined ? undefined : snoozedFolder(mail)?.id,
      snoozedName: mail?.snoozeMailboxName,
      hours: mail?.snoozes ?? {},
      muted: mail?.muted ?? [],
    };
  }

  private activeRuntimes(view: View): readonly AccountRuntime[] {
    if (view.kind === "allInboxes" || (view.kind === "search" && view.everyAccount)) {
      return [...this.runtimes.values()].filter(({ account }) => {
        const kind = this.state.trouble[account.ref.signInId]?.kind;
        return kind === undefined || kind === "unreachable";
      });
    }
    const active = this.state.active === undefined ? undefined : this.runtimes.get(this.state.active);
    return active === undefined ? [] : [active];
  }

  mailboxes(key: AccountKey): readonly Mailbox[] {
    return this.state.mail[key]?.mailboxes ?? [];
  }

  async switchAccount(key: AccountKey): Promise<void> {
    if (!this.state.accounts.some((account) => account.key === key)) return;
    this.patch({ active: key });
    await this.show(INBOX, true);
  }

  /** Shows another view, from its first page. */
  async show(view: View, force = false): Promise<void> {
    if (!force && sameView(view, this.state.view)) return;
    this.behind = undefined;
    this.patch({ view, list: LOADING, selection: NO_SELECTION, behind: undefined, marks: NO_MARKS });
    await this.reload();
  }

  /** To look for this in the account, or in all of them when their inboxes are together. */
  searchFor(text: string): SearchView {
    const { view } = this.state.behind ?? this.state;
    const search = { kind: "search", text, at: Date.now(), everyAccount: view.kind === "allInboxes" } as const;
    // Of several servers, what all of them do: the screen says one thing.
    // The phone does too, and one that keeps mail may not have heard of its server yet.
    const filtersAlone = this.activeRuntimes({ ...search, filtersAlone: false }).every(
      ({ client, source }) => searchesFiltersAlone(client.currentSession) || (source.isKept === true && client.currentSession === undefined),
    );
    return { ...search, filtersAlone };
  }

  /** Whether there is somewhere to look without a connection. */
  canSearchHere(view: SearchView): boolean {
    return this.activeRuntimes(view).some(({ source }) => source.isKept === true);
  }

  /** Whether this one was made: a view that is not on the list any more was. */
  hasSearched(view: SearchView): boolean {
    return this.searched === view;
  }

  /** Once for each view. */
  async search(view: SearchView): Promise<void> {
    if (this.searched === view) return;
    this.searched = view;
    const { behind = this.state } = this.state;
    this.behind ??= { pages: this.pages, acts: this.actCount, whole: this.state.list.status === "ready" };
    this.pages = new Map();
    this.patch({ view, list: LOADING, selection: NO_SELECTION, marks: NO_MARKS, behind });
    await this.reload();
  }

  /** The list that was there before the search, at once, and then what is new in it. */
  async leaveSearch(): Promise<void> {
    const before = this.uncover();
    if (before === undefined) return;
    const [first, ...others] = this.activeRuntimes(this.state.view).map(({ account }) => account.key);
    for (const key of others) this.news.add(key);
    if (!before.whole) await this.reload();
    else if (first !== undefined) await this.hear(first);
  }

  private uncover(): Behind | undefined {
    const before = this.behind;
    const { behind } = this.state;
    this.behind = undefined;
    if (before === undefined || behind === undefined) return undefined;
    this.listRequest += 1;
    this.pages = before.pages;
    this.patch({ view: behind.view, list: { ...behind.list, refreshing: false }, selection: NO_SELECTION, behind: undefined, marks: NO_MARKS });
    // What was done to the results was done to these too.
    this.mapPages((rows) => rows.flatMap((row) => this.withWhatFollows(row, before.acts, behind.view) ?? []));
    return before;
  }

  /** Marks the words of a search in what it found. */
  private async mark({ account: { key }, source }: AccountRuntime, view: View, { rows, onPhone }: Pick<Page, "rows" | "onPhone">, request: number): Promise<void> {
    if (view.kind !== "search" || rows.length === 0) return;
    const found = await source.marks(view, rows, onPhone !== undefined);
    if (request !== this.listRequest || found.length === 0) return;
    this.patch({ marks: { ...this.state.marks, ...Object.fromEntries(found.map((one) => [markKey(key, one.emailId), one])) } });
  }

  async refresh(): Promise<void> {
    this.patch({ list: { ...this.state.list, refreshing: true } });
    await this.reopen();
    await Promise.all(this.activeRuntimes(this.state.view).map(async ({ source }) => await source.heed?.()));
    await Promise.all([this.reload(true), this.reloadFolders()]);
  }

  /** `isAsked`: by the person. Without it, a search that the phone answered is not changed for the server's. */
  private async reload(isAsked = false): Promise<void> {
    const request = ++this.listRequest;
    const { view } = this.state;
    const runtimes = this.activeRuntimes(view);
    // Nothing open yet to ask: the list waits for it.
    if (runtimes.length === 0) {
      if (view.kind === "allInboxes") this.pages = new Map();
      this.patch({ list: { ...this.state.list, refreshing: false } });
      return;
    }
    const answers = await Promise.allSettled(
      runtimes.map(async (runtime) => {
        const { key } = runtime.account;
        return [key, await this.fetchPage(runtime, view, undefined, !isAsked && this.pages.get(key)?.onPhone !== undefined)] as const;
      }),
    );
    if (request !== this.listRequest) return;
    const pages = answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
    const failed = answers.find((answer) => answer.status === "rejected");
    // Of several accounts, those that answered are shown.
    if (pages.length > 0) {
      const marking = pages.flatMap(([key, page]) => {
        const runtime = this.runtimes.get(key);
        return runtime === undefined ? [] : [this.mark(runtime, view, page, request)];
      });
      // What the phone found it marks at once. The list is drawn with it, and not twice.
      if (pages.some(([, { onPhone }]) => onPhone !== undefined)) await within(Promise.all(marking), MARKING_MS, undefined);
      if (request !== this.listRequest) return;
      const before = this.pages;
      // As when its server answers what the phone had shown: a row that says the same is not drawn again.
      this.pages = new Map(pages.map(([key, page]) => [key, keepingSame(before.get(key), page)]));
      this.publish(failed === undefined ? undefined : apiErrorFromThrown(failed.reason).kind);
    } else if (failed !== undefined) {
      const { kind } = apiErrorFromThrown(failed.reason);
      // What was already on screen stays: losing the network is no reason to
      // take away mail the person was reading.
      const { rows } = this.state.list;
      this.patch({
        list: {
          status: rows.length > 0 ? "ready" : "failed",
          rows,
          more: false,
          refreshing: false,
          error: kind,
          isPhoneBroken: failed.reason instanceof PhoneFailed,
          refused: failed.reason instanceof MailApiError && refusalFor(failed.reason.methodError?.type ?? "") !== undefined,
        },
      });
    }
  }

  async loadMore(): Promise<void> {
    const request = this.listRequest;
    if (this.loadingMore === request || !this.state.list.more) return;
    this.loadingMore = request;
    const { view } = this.state;
    try {
      const next = await Promise.all(
        this.activeRuntimes(view).map(async (runtime) => {
          const page = this.pages.get(runtime.account.key);
          if (page?.more !== true) return undefined;
          return [
            runtime.account.key,
            page,
            await this.fetchPage(runtime, view, page),
          ] as const;
        }),
      );
      if (request !== this.listRequest) return;
      for (const item of next) {
        if (item === undefined) continue;
        const [key, asked, page] = item;
        // Some may have left meanwhile.
        const before = this.pages.get(key) ?? asked;
        const known = new Set(before.rows.map((row) => row.key));
        const fresh = page.rows.filter((row) => !known.has(row.key));
        this.pages.set(key, { ...page, position: page.position + before.position - asked.position, rows: [...before.rows, ...fresh] });
        const runtime = this.runtimes.get(key);
        if (runtime !== undefined) void this.mark(runtime, view, { ...page, rows: fresh }, request);
      }
      this.publish();
    } catch {
      // The rows on screen are still good. Scrolling again asks again.
    } finally {
      if (this.loadingMore === request) this.loadingMore = undefined;
    }
  }

  /** The next ones after `page`, with what was done here and its server may not have done yet. */
  private async fetchPage({ source }: AccountRuntime, view: View, page?: Page, onPhone = page?.onPhone !== undefined): Promise<Page> {
    const asked = this.actCount;
    const next = await source.page(view, page === undefined ? undefined : { row: page.rows.at(-1), position: page.position }, PAGE_SIZE, onPhone);
    return { ...next, rows: next.rows.flatMap((one) => this.withWhatFollows(one, asked, view) ?? []) };
  }

  /** The row once these are done, or undefined when it is not in this view any more. */
  private painted(row: Row, wishes: readonly Wish[], view: View): Row | undefined {
    const { snoozed, mailboxes } = this.known(row.account);
    const messages = row.messages.map((email) => wishes.reduce((now, wish) => withWish(now, wish, snoozed), email));
    if (messages.every((email, index) => email === row.messages[index])) return row;
    const latest = messages.find(({ id }) => id === row.latest.id) ?? row.latest;
    return shownIn(view, mailboxes, { ...row, messages, latest });
  }

  /** Puts the accounts' pages together, newest first. */
  private publish(error?: ApiErrorKind): void {
    const pages = [...this.pages.values()];
    const rows = mergePages(pages);
    const { selection } = this.state;
    const here = selection.size === 0 ? [] : rows.filter(({ key }) => selection.has(key));
    this.patch({
      ...(here.length === selection.size ? {} : { selection: new Set(here.map(({ key }) => key)) }),
      list: {
        status: "ready",
        rows,
        more: pages.some((page) => page.more),
        refreshing: false,
        error,
        onPhone: together(pages.flatMap((page) => page.onPhone ?? [])),
        isPartlyOnPhone: pages.some((page) => page.onPhone !== undefined) && pages.some((page) => page.onPhone === undefined),
      },
    });
  }

  private async reloadFolders(runtimes: readonly AccountRuntime[] = this.liveRuntimes()): Promise<void> {
    const entries = await Promise.all(
      runtimes.map(async (runtime) => {
        try {
          const { key } = runtime.account;
          const mail = await loadAccountMail(runtime);
          this.kept?.remember(key, aboutOf(mail, this.state.mail[key]));
          return [key, same(this.state.mail[key], runtime.source.triage?.(mail) ?? mail)] as const;
        } catch {
          return undefined;
        }
      }),
    );
    this.patch({
      mail: { ...this.state.mail, ...Object.fromEntries(entries.filter((entry) => entry !== undefined)) },
    });
  }

  private liveRuntimes(): readonly AccountRuntime[] {
    return [...this.runtimes.values()].filter(
      ({ account }) => this.state.trouble[account.ref.signInId] === undefined,
    );
  }

  toggleSelected(key: string): void {
    const selection = new Set(this.state.selection);
    if (!selection.delete(key)) selection.add(key);
    this.patch({ selection });
  }

  /** Every conversation that is on the list, and not those further down that were not asked for. */
  selectAll(): void {
    this.patch({ selection: new Set(this.state.list.rows.map(({ key }) => key)) });
  }

  clearSelection(): void {
    if (this.state.selection.size > 0) this.patch({ selection: NO_SELECTION });
  }

  /** The conversations an action from the top bar applies to. */
  selectedRows(): readonly Row[] {
    return this.state.list.rows.filter((row) => this.state.selection.has(row.key));
  }

  /** How many messages deleting these erases: those in Trash, for somebody looking at it. Ask first. */
  erases(rows: readonly Row[]): number {
    return rows.flatMap((row) => this.wishes({ kind: "delete" }, row)).reduce((sum, wish) => sum + (wish.kind === "erase" ? wish.ids.length : 0), 0);
  }

  /** Whether an action would do anything to a conversation, here. */
  can(action: Action, row: Row): boolean {
    return this.wishes(verbOf(action), row).length > 0;
  }

  private wishes(verb: Verb, row: Row): readonly Wish[] {
    if (verb.kind === "mute" && this.isMuted(row)) return [];
    return wishesFor(verb, row, this.folders(row.account));
  }

  private folders(key: AccountKey): Folders {
    const { mailboxes, snoozed } = this.known(key);
    return { mailboxes, snoozed, shown: mailboxOf(this.state.view, mailboxes)?.id };
  }

  isMuted({ account, threadId }: Pick<Row, "account" | "threadId">): boolean {
    return this.state.mail[account]?.muted.includes(threadId) === true;
  }

  /**
   * Applies an action at once on screen, then on the server.
   *
   * It is about the messages of these rows, as the person saw them, and nothing
   * that arrived since. Without an answer it is asked for again. If that does not
   * help, or the server refuses, the list goes back to how it was, the person is
   * told, and the server is asked how things are.
   */
  async act(action: Action, rows: readonly Row[]): Promise<void> {
    const verb = verbOf(action);
    const jobs = rows.map((row) => ({ account: row.account, wishes: this.wishes(verb, row), before: row.messages }));
    this.clearSelection();
    await this.perform(verb, jobs);
  }

  /** To Trash with one message, wherever it is: the rest of its conversation stays. */
  async deleteMessage(account: AccountKey, email: Email): Promise<void> {
    await this.perform({ kind: "delete" }, [{ account, wishes: deletionOf(email, this.folders(account)), before: [email] }]);
  }

  /** The reader showed these. Nobody asked for it, so there is nothing to undo. */
  async markRead(account: AccountKey, emails: readonly Email[]): Promise<void> {
    const ids = emails.map(({ id }) => id);
    if (ids.length === 0) return;
    await this.perform({ kind: "markRead" }, [{ account, wishes: [{ kind: "keywords", ids, set: { $seen: true } }], before: emails }], true);
  }

  /**
   * What somebody did from a notice, to the messages that it named. True when it is done, or on
   * the phone until it is; false when nobody could say so. There is no offer to undo it: nobody
   * may be looking.
   */
  async actFromNotice(account: AccountKey, verb: Verb, emails: readonly Email[]): Promise<boolean> {
    if (!this.runtimes.has(account)) return false;
    const mailboxes = this.mailboxes(account);
    const jobs = emails.map((email): Job => {
      const threadId = email.threadId ?? email.id;
      // Out of the folder that it was told of, whatever is on the screen.
      const shown = mailboxes.find(({ id }) => email.mailboxIds?.[id] === true)?.id;
      const wishes = wishesFor(verb, { threadId, messages: [email], latest: email }, { ...this.folders(account), shown });
      // Nothing is erased for good by somebody who cannot see what.
      return { account, wishes: wishes.filter(({ kind }) => kind !== "erase"), before: [email] };
    });
    return this.perform(verb, jobs, true);
  }

  /** The number of the last action before which every one has its answer: what is read from now on has them. */
  answeredActs(): number {
    const waiting = this.state.acts.find(({ pending }) => pending);
    return waiting === undefined ? this.actCount : waiting.id - 1;
  }

  /** False when some of it did not go well. */
  private async perform(verb: Verb, all: readonly Job[], quiet = false): Promise<boolean> {
    const jobs = all.filter(({ account, wishes }) => wishes.length > 0 && this.runtimes.has(account));
    if (jobs.length === 0) return true;
    const id = (this.actCount += 1);
    const { view, active } = this.state;
    const place = { view, active };
    const accounts = [...new Set(jobs.map(({ account }) => account))];
    const wishes = Object.fromEntries(
      accounts.map((key) => [key, gathered(jobs.flatMap((job) => (job.account === key ? job.wishes : [])))]),
    );

    // Before painting: the way back starts from how things are now.
    const runs = accounts.flatMap((account) => {
      const acted = this.runtimes.get(account)?.source.act(
        wishes[account] ?? [],
        jobs.flatMap((job) => (job.account === account ? job.before : [])),
      );
      return acted === undefined ? [] : [{ account, action: acted.id, reversible: acted.reversible, settled: acted.settled }];
    });
    const rows = this.paint(wishes);
    this.patch({ acts: [...this.state.acts, { id, wishes, pending: true }].slice(-ACTS) });
    const count = (runs: readonly Run[]): Pick<UndoOffer, "conversations" | "messages"> => countOf(jobs, runs);
    if (!quiet) {
      const reversible = runs.every((run) => run.reversible);
      this.way = reversible ? { id, runs, rows, place } : undefined;
      const folder = verb.kind === "move" ? accounts.flatMap((key) => this.mailboxes(key)).find((mailbox) => mailbox.id === verb.to) : undefined;
      this.patch({ undo: { id, verb, folder, ...count([]), reversible } });
    }

    this.writing += 1;
    const outcomes = await Promise.all(runs.map(async ({ account, settled }): Promise<Run> => ({ account, ...(await settled) })));
    // Taken back meanwhile: what counts is how that ends.
    const undone = !this.state.acts.some((act) => act.id === id);
    const wrong = outcomes.some(wentWrong);
    if (!undone) {
      const done = count(outcomes);
      if (wrong) {
        const left = doneOf(wishes, outcomes);
        // On the list under a search it was painted before, and has to come back too.
        if (this.behind !== undefined) this.behind.whole = false;
        this.patch({ acts: this.state.acts.flatMap((act) => (act.id !== id ? act : Object.keys(left).length === 0 ? [] : { ...act, wishes: left, pending: false })) });
        this.putBack(rows, place);
        this.paint(left);
        for (const key of accounts) this.news.add(key);
      } else this.patch({ acts: this.state.acts.map((act) => (act.id === id ? { ...act, pending: false } : act)) });
      if (this.state.undo?.id === id) {
        if (done.conversations === 0) this.dismissUndo(id);
        else if (outcomes.some(({ refused, missed }) => refused.length + missed.length > 0)) this.patch({ undo: { ...this.state.undo, ...done } });
      }
      if (wrong || outcomes.some(({ missed }) => missed.length > 0)) {
        const readAgain = await this.readAgain(rows, place);
        if (wrong && !quiet) this.say(outcomes, done.messages, readAgain);
      }
    }
    await this.settled(accounts);
    return !wrong;
  }

  private say(outcomes: readonly Outcome[], done: number, readAgain: boolean, undoing = false): void {
    const refused = new Set(outcomes.flatMap((outcome) => outcome.refused)).size;
    const kind = outcomes.some(({ lost }) => lost) ? "unknown" : outcomes.some(({ folderGone }) => folderGone) ? "folderGone" : done > 0 ? "partly" : "refused";
    this.fail(kind, { undoing, done, refused, readAgain });
  }

  private fail(kind: Failure["kind"], about: Omit<Failure, "id" | "kind">): void {
    const id = this.state.failedAction + 1;
    this.patch({ failedAction: id, failure: { id, kind, ...about } });
  }

  dismissFailure(id: number): void {
    if (this.state.failure?.id === id) this.patch({ failure: undefined });
  }

  /** Asks for these conversations, wherever in the list they are. False if nobody answers. */
  private async readAgain(rows: readonly Row[], place: Place): Promise<boolean> {
    // Another list has asked for itself since.
    if (rows.length === 0 || !this.isHere(place)) return true;
    const asked = this.actCount;
    const { view } = place;
    try {
      const answers = await Promise.all(
        [...new Set(rows.map(({ account }) => account))].map(async (key) =>
          this.runtimes.get(key)?.source.again(view, rows.filter(({ account }) => account === key)),
        ),
      );
      if (!this.isHere(place)) return true;
      const now = new Map(answers.flatMap((answer) => [...(answer ?? [])]));
      const fresh = [...now.values()].flatMap((row) => (row === undefined ? [] : (this.withWhatFollows(row, asked, view) ?? [])));
      const kept = new Set(fresh.map(({ key }) => key));
      this.mapPages((current) => current.filter(({ key }) => !now.has(key) || kept.has(key)));
      this.replaceRows(new Map(fresh.map((row) => [row.key, row])));
      this.insertRows(fresh);
      return true;
    } catch {
      return false;
    }
  }

  /** What an answer says, with what was done here and its server may not have done when it gave it. */
  private withWhatFollows(row: Row, asked: number, view: View): Row | undefined {
    const wishes = this.state.acts.filter(({ id, pending }) => pending || id > asked).flatMap((act) => act.wishes[row.account] ?? []);
    return wishes.length === 0 ? row : this.painted(row, wishes, view);
  }

  /** Changes reached a server, or did not. What it announced meanwhile is read now. */
  private async settled(accounts: readonly AccountKey[]): Promise<void> {
    this.writing -= 1;
    const [key] = this.news;
    // What is stored here is counted when its server has it, and a round heard it.
    for (const one of accounts) if (this.runtimes.get(one)?.source.isKept !== true) this.uncounted.add(one);
    // Not while another one is on its way: the answer would be from before it.
    if (this.writing > 0) return;
    const unread = [...this.unread];
    this.unread = new Set();
    for (const one of unread) void this.reread(one);
    const uncounted = [...this.uncounted];
    this.uncounted = new Set();
    const counted = this.recount(uncounted);
    if (key !== undefined) await this.hear(key);
    await counted;
  }

  /** What an action changes of an account: its counters, what is snoozed and what is muted. */
  private async recount(accounts: readonly AccountKey[]): Promise<void> {
    await Promise.all(
      accounts.map(async (key) => {
        const runtime = this.runtimes.get(key);
        const before = this.state.mail[key];
        if (runtime === undefined || before === undefined) return;
        const [mailboxes, triage] = await Promise.all([
          fetchMailboxes(runtime.client, runtime.account.ref.accountId).catch(() => before.mailboxes),
          before.triage ? fetchTriage(runtime).catch(() => ({})) : {},
        ]);
        if (this.writing > 0) this.uncounted.add(key);
        else this.patchMail(key, { mailboxes: same(before.mailboxes, mailboxes), ...triage });
      }),
    );
  }

  /** Paints these on the list, and returns the rows they changed as they were. */
  private paint(wishes: Act["wishes"]): readonly Row[] {
    const { view } = this.state;
    const before: Row[] = [];
    this.mapPages((rows, key) => {
      const mine = wishes[key];
      if (mine === undefined) return rows;
      return rows.flatMap((row) => {
        const next = this.painted(row, mine, view);
        if (next !== row) before.push(row);
        return next ?? [];
      });
    });
    for (const { account: { key } } of this.runtimes.values()) {
      const mine = wishes[key];
      const mail = this.state.mail[key];
      if (mine === undefined || mail === undefined) continue;
      const muted = new Set(mail.muted);
      const snoozes = { ...mail.snoozes };
      for (const wish of mine) {
        if (wish.kind === "mute") for (const thread of wish.threadIds) if (wish.muted) muted.add(thread); else muted.delete(thread);
        if (wish.kind === "snooze") for (const one of wish.ids) snoozes[one] = wish.until;
      }
      if (mine.some(({ kind }) => kind === "mute" || kind === "snooze")) this.patchMail(key, { muted: [...muted], snoozes });
    }
    return before;
  }

  private isHere({ view, active }: Place): boolean {
    return sameView(view, this.state.view) && active === this.state.active;
  }

  /** The rows as they were, if their list is still the one on the screen. */
  private putBack(rows: readonly Row[], place: Place): boolean {
    if (!this.isHere(place)) return false;
    this.replaceRows(new Map(rows.map((row) => [row.key, row])));
    this.insertRows(rows);
    return true;
  }

  async undo(): Promise<void> {
    const { way } = this;
    this.way = undefined;
    this.patch({ undo: undefined });
    if (way === undefined) return;
    this.patch({ acts: this.state.acts.filter(({ id }) => id !== way.id) });
    const here = this.putBack(way.rows, way.place);
    this.writing += 1;
    const outcomes = await Promise.all(
      way.runs.map(async ({ account, action }): Promise<Outcome> => (await this.runtimes.get(account)?.source.undo(action)) ?? FORGOTTEN),
    );
    for (const { account } of way.runs) if (this.runtimes.get(account)?.source.isKept !== true) this.news.add(account);
    if (outcomes.some((outcome) => wentWrong(outcome) || outcome.missed.length > 0)) {
      const readAgain = await this.readAgain(way.rows, way.place);
      if (outcomes.some(wentWrong)) this.say(outcomes, 0, readAgain, true);
    }
    await this.settled(way.runs.map(({ account }) => account));
    // Another list has to ask: what came back may be anywhere in it.
    if (!here && this.behind !== undefined) this.behind.whole = false;
    if (!here) await this.reload();
  }

  /** The offer expired, or was dismissed. */
  dismissUndo(id: number): void {
    if (this.state.undo?.id !== id) return;
    this.way = undefined;
    this.patch({ undo: undefined });
  }

  private replaceRows(rows: ReadonlyMap<string, Row>): void {
    this.mapPages((current) => current.map((row) => rows.get(row.key) ?? row));
  }

  private insertRows(rows: readonly Row[]): void {
    this.mapPages((current, key) => {
      const mine = rows.filter((row) => row.account === key);
      const known = new Set(current.map((row) => row.key));
      return [...current, ...mine.filter((row) => !known.has(row.key))].sort(compareRows);
    });
  }

  private mapPages(change: (rows: readonly Row[], key: AccountKey) => readonly Row[]): void {
    for (const [key, page] of this.pages) {
      const rows = change(page.rows, key);
      // The next page is asked for by position, and what left the folder no
      // longer counts: without this, that many older rows would be skipped.
      const position = page.position + rows.length - page.rows.length;
      this.pages.set(key, { ...page, rows, position });
    }
    if (this.state.list.status === "ready") this.publish();
  }
}

const verbOf = (action: Action): Verb => (typeof action === "string" ? { kind: action } : action);

/** Messages that were read when the actions up to `since` were done, with what was done to them after. */
export function sinceThen(emails: readonly Email[], acts: readonly Act[], since: number, account: AccountKey, snoozed: string | undefined): readonly Email[] {
  const wishes = acts.filter(({ id }) => id > since).flatMap((act) => act.wishes[account] ?? []);
  return wishes.length === 0 ? emails : emails.map((email) => wishes.reduce((now, wish) => withWish(now, wish, snoozed), email));
}

/** Of a way back that nobody knows any more. */
const FORGOTTEN: Outcome = { refused: [""], missed: [], folderGone: false, lost: false };

/** Of what was asked for, what was done: nothing of an account that did not answer. */
function doneOf(wishes: Act["wishes"], outcomes: readonly Run[]): Act["wishes"] {
  return Object.fromEntries(
    outcomes.flatMap(({ account, lost, refused }) => {
      const left = lost ? [] : withoutNames(wishes[account] ?? [], new Set(refused));
      return left.length === 0 ? [] : [[account, left]];
    }),
  );
}

/** To how many it was done, as far as the servers have said. */
function countOf(jobs: readonly Job[], outcomes: readonly Run[]): Pick<UndoOffer, "conversations" | "messages"> {
  const left = jobs.map(({ account, wishes }) => {
    const mine = outcomes.find((outcome) => outcome.account === account);
    if (mine === undefined) return wishes;
    return mine.lost ? [] : withoutNames(wishes, new Set([...mine.refused, ...mine.missed]));
  });
  const messages = left.map((wishes) => new Set(wishes.flatMap((wish) => (wish.kind === "mute" ? [] : wish.ids))).size);
  return { conversations: left.filter((wishes) => wishes.length > 0).length, messages: messages.reduce((sum, one) => sum + one, 0) };
}

const wentWrong = ({ refused, lost }: Outcome): boolean => lost || refused.length > 0;

/** The folder of what is snoozed. It has no role, and the server says its name. */
export const snoozedFolder = ({ mailboxes, snoozeMailboxName: name }: AccountMail): Mailbox | undefined =>
  name === undefined ? undefined : mailboxes.find((mailbox) => mailbox.role === null && mailbox.name === name);

/**
 * Several accounts' pages as one list.
 *
 * An account that still has older mail bounds what can be shown: below its
 * oldest row, something it has not sent yet may belong in between. Rows past
 * that point wait for the next page instead of jumping around later.
 */
export function mergePages(pages: readonly Pick<Page, "rows" | "more">[]): readonly Row[] {
  if (pages.length === 1) return pages[0]?.rows ?? [];
  const bounds = pages
    .filter((page) => page.more)
    .map((page) => page.rows[page.rows.length - 1])
    .filter((row) => row !== undefined);
  return pages
    .flatMap((page) => page.rows)
    .filter((row) => bounds.every((bound) => compareRows(row, bound) <= 0))
    .sort(compareRows);
}

/** What did not change stays the same object, and is not drawn again. */
const same = <T>(before: T | undefined, next: T): T =>
  before !== undefined && JSON.stringify(before) === JSON.stringify(next) ? before : next;

function keepingSame(before: Page | undefined, next: Page): Page {
  if (before === undefined) return next;
  const known = new Map(before.rows.map((row) => [row.key, row]));
  return { ...next, rows: next.rows.map((row) => same(known.get(row.key), row)) };
}

/** A first page that came again, with the older rows that were already there. */
function withNewTop(before: Page, top: Page): Page {
  const last = top.rows[top.rows.length - 1];
  if (!top.more || last === undefined) return top;
  const fresh = new Set(top.rows.map((row) => row.key));
  const older = before.rows.filter((row) => !fresh.has(row.key) && compareRows(row, last) > 0);
  return older.length === 0
    ? top
    : { rows: [...top.rows, ...older], position: top.position + older.length, more: before.more, onPhone: top.onPhone };
}

async function fetchTriage({ account, client }: Pick<AccountRuntime, "account" | "client">): Promise<Pick<AccountMail, "muted" | "snoozes">> {
  const { accountId } = account.ref;
  const [muted, snoozes] = await Promise.all([fetchMutedThreadIds(client, accountId), fetchSnoozes(client, accountId)]);
  return { muted: [...muted], snoozes: Object.fromEntries(snoozes.map(({ id, until }) => [id, until])) };
}

async function loadAccountMail({ account, client }: Pick<AccountRuntime, "account" | "client">): Promise<AccountMail> {
  const { accountId } = account.ref;
  const mailboxes = await fetchMailboxes(client, accountId);
  const session = client.currentSession;
  const triage = sessionHasTriage(session, accountId);
  // Labels and their colours are a nicety: without them the mail still reads.
  const [{ labels, ...prefs }, scheduled, identities, { muted, snoozes }, unsent] = await Promise.all([
    sessionHasPrefs(session, accountId)
      ? fetchPrefs(client, accountId).then(
          ({ prefs }) => {
            const metadata = metadataFromPrefs(prefs.labels);
            const known = Object.keys(metadata).filter(isLabelKeyword);
            return { ...chosen(prefs), labels: deriveLabels([], { known, metadata }) };
          },
          // Nobody knows what the person chose: ask.
          () => ({ ...chosen(DEFAULT_PREFS), labels: [], imagesPolicy: "ask" as const }),
        )
      : Promise.resolve({ ...chosen(DEFAULT_PREFS), labels: [] }),
    fetchScheduled(client, accountId, { now: Date.now(), undoWindowSeconds: 30 }).then(
      (sends) => sends.length,
      () => 0,
    ),
    fetchIdentities(client, accountId).catch(() => undefined),
    triage ? fetchTriage({ account, client }).catch(() => NO_TRIAGE) : NO_TRIAGE,
    fetchUnsent(client, accountId, { now: Date.now(), undoWindowSeconds: 30 }).catch(() => []),
  ]);
  return {
    mailboxes,
    labels,
    snoozeMailboxName: snoozeMailboxName(session),
    scheduled,
    ownName: identities?.[0]?.name || account.address,
    identities,
    triage,
    muted,
    snoozes,
    unsent,
    ...prefs,
  };
}

/** What is kept on the phone of an account, for when its server does not answer. */
export type AboutMail = Omit<AccountMail, "mailboxes" | "identities" | "unsent" | "scheduled">;

/** `before`: what was known, for what the server did not say this time. */
const aboutOf = ({ mailboxes: _mailboxes, identities, unsent: _unsent, scheduled: _scheduled, ...about }: AccountMail, before: AccountMail | undefined): AboutMail => ({
  ...about,
  lastIdentities: identities ?? before?.identities ?? before?.lastIdentities,
});

/** From which addresses an account writes: as its server says now, or as it said last. */
export const identitiesOf = (mail: AccountMail | undefined): readonly Identity[] => mail?.identities ?? mail?.lastIdentities ?? NO_IDENTITIES;
/** Always the same, for who looks at whether it changed. */
const NO_IDENTITIES: readonly Identity[] = [];

/** The picture of a company, for a circle. Its address changes when it does: the phone keeps it by that. */
export function pictureOf(server: string, { isDefault, avatar, logoUrl, iconUrl }: Branding): Pick<AccountBrand, "picture" | "plate"> {
  if (avatar !== undefined) return avatar.url === "" ? {} : { picture: `${server}${avatar.url}`, plate: avatar.plate };
  // A server from before that. Of its pictures, the one whose drawing is whole inside a circle.
  return isDefault || (logoUrl === "" && iconUrl === undefined) ? {} : { picture: `${server}/branding/icons/icon-maskable-192.png` };
}

const NO_TRIAGE: Pick<AccountMail, "muted" | "snoozes"> = { muted: [], snoozes: {} };

/** What is changed from here. The same ones as on the web, and in the same place. */
export type Preferences = Pick<Prefs, "imagesPolicy" | "autoAdvance" | "undoSendSeconds" | "keyboardShortcuts">;

const shown = ({ undoSendSeconds, keyboardShortcuts, ...same }: Partial<Preferences>): Partial<AccountMail> => ({
  ...same,
  ...(undoSendSeconds === undefined ? {} : { undoSeconds: undoSendSeconds }),
  ...(keyboardShortcuts === undefined ? {} : { shortcuts: keyboardShortcuts }),
});

const chosen = ({
  imagesPolicy,
  signatures,
  undoSendSeconds,
  autoAdvance,
  keyboardShortcuts,
  folderVisibility,
}: Prefs): Pick<AccountMail, "imagesPolicy" | "signatures" | "undoSeconds" | "autoAdvance" | "shortcuts" | "folderVisibility"> => ({
  imagesPolicy,
  signatures,
  undoSeconds: undoSendSeconds,
  autoAdvance,
  shortcuts: keyboardShortcuts,
  folderVisibility,
});

/** Of an account that nobody asked its server about. */
const NOTHING_KNOWN: AccountMail = {
  ...chosen(DEFAULT_PREFS),
  // Nobody knows what the person chose: ask.
  imagesPolicy: "ask",
  mailboxes: [],
  labels: [],
  snoozeMailboxName: undefined,
  scheduled: 0,
  ownName: "",
  identities: undefined,
  triage: false,
  muted: [],
  snoozes: {},
  unsent: [],
};
