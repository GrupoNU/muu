import { JmapClient } from "@muu/core/api/jmap";
import { ApiError, apiErrorFromThrown, type ApiErrorKind } from "@muu/core/api/errors";
import { isTemporary, pauseBeforeReopening } from "@muu/core/api/patience";
import { fetchBranding } from "@muu/core/branding/branding";
import { deletion, type MessageAction } from "@muu/core/mail/actions";
import { fetchEmailsByIds, fetchMailboxes, queryEmails } from "@muu/core/mail/api";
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
  type ImagesPolicy,
  type Prefs,
  type SignaturePrefs,
} from "@muu/core/mail/prefs";
import { fetchScheduled } from "@muu/core/mail/scheduled";
import { snoozeMailboxName } from "@muu/core/mail/triage";
import { isFlagged, isSeen, type Email, type Mailbox } from "@muu/core/mail/types";
import { inverseActionFor } from "@muu/core/mail/undo";
import {
  deleteMessages,
  fetchIdentities,
  hasFailures,
  moveMessages,
  refetchEmails,
  setKeyword,
  type Identity,
} from "@muu/core/mail/write";

import type { Reach } from "../compose/writing";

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
import { compareRows, makeRow, type Row } from "./rows";
import { byRole, filterFor, hiddenMailboxes, INBOX, mailboxOf, sameView, type View } from "./view";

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
  /** The signatures the person chose, for new messages and for answers. */
  readonly signatures: SignaturePrefs;
  /** For how long a message can be called back. The server holds it. */
  readonly undoSeconds: number;
}

export interface UndoOffer {
  readonly id: number;
  readonly kind: "archive" | "delete";
  readonly count: number;
}

export interface ListState {
  readonly status: "loading" | "ready" | "failed";
  readonly rows: readonly Row[];
  /** There are older conversations to ask for. */
  readonly more: boolean;
  readonly refreshing: boolean;
  readonly error?: ApiErrorKind | undefined;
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
  readonly undo?: UndoOffer | undefined;
  /** An action the server refused; the list is already back as it was. */
  readonly failedAction: number;
}

/** What can be done to conversations from the list or the reader. */
export type RowAction = "archive" | "delete" | "markRead" | "markUnread" | "star" | "unstar";

export const PAGE_SIZE = 40;

const LOADING: ListState = { status: "loading", rows: [], more: false, refreshing: false };
const NO_SELECTION: ReadonlySet<string> = new Set();

export interface AccountRuntime {
  readonly account: Account;
  readonly client: JmapClient;
  readonly fetchImpl: typeof fetch;
  readonly live: boolean;
}

/** One account's share of the list on screen. */
interface Page {
  readonly rows: readonly Row[];
  /** Conversations asked for so far, hidden ones included. */
  readonly position: number;
  readonly more: boolean;
}

/**
 * The state behind every screen.
 *
 * It holds no transport of its own: each sign-in brings one, and everything
 * is asked through the JMAP client of @muu/core. Epic M6 puts a local database
 * between the two; the shape of {@link MailState} is what stays.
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
    failedAction: 0,
  };
  private readonly listeners = new Set<() => void>();
  private readonly runtimes = new Map<AccountKey, AccountRuntime>();
  private readonly readings = new Map<AccountKey, Reading>();
  private pages = new Map<AccountKey, Page>();
  /** Each list request takes a number; an answer to an old one is dropped. */
  private listRequest = 0;
  private loadingMore = false;
  private undoCount = 0;
  private connections = new Map<string, Connection>();
  private readonly retries = new Map<string, { readonly timer: ReturnType<typeof setTimeout> | undefined; readonly tries: number }>();
  /** Changes on their way to a server. News from it waits for them. */
  private writing = 0;
  private news = new Set<AccountKey>();
  private undoWork: (() => Promise<void>) | undefined;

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
    });
    if (known.length > 0) {
      await Promise.all(connections.map((connection) => this.open([connection])));
    } else {
      await this.open(connections);
    }
  }

  /** Forgets everything in memory. */
  close(): void {
    for (const { timer } of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.connections.clear();
    this.runtimes.clear();
    this.readings.clear();
    this.pages.clear();
    this.news.clear();
    this.undoWork = undefined;
    this.listRequest += 1;
    this.patch({ ready: false, accounts: [], active: undefined, mail: {}, trouble: {}, list: LOADING });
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
    const mine = this.state.accounts.find((account) => account.ref.signInId === connection.signIn.id);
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
    clearTimeout(this.retries.get(signInId)?.timer);
    this.retries.delete(signInId);
    for (const [key, { ref }] of this.readings) if (ref.signInId === signInId) this.readings.delete(key);
    const gone = new Set<string>();
    for (const [key, { account }] of this.runtimes) {
      if (account.ref.signInId !== signInId) continue;
      this.runtimes.delete(key);
      this.pages.delete(key);
      this.news.delete(key);
      gone.add(key);
    }
    const mail = Object.fromEntries(Object.entries(this.state.mail).filter(([key]) => !gone.has(key)));
    // An undo may hold rows of this mail. The offer goes with it.
    this.undoWork = undefined;
    this.listRequest += 1;
    this.patch({ mail, undo: undefined, selection: NO_SELECTION });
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
    // Off every list, also the one with all the inboxes.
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
    if (this.state.view.kind === "allInboxes" || runtimes.some(({ account }) => account.key === active)) {
      await this.reload();
    }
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
        ...(brand.isDefault || (brand.logoUrl === "" && brand.iconUrl === undefined)
          ? {}
          : { picture: `${server}/branding/icons/apple-touch-icon.png` }),
        ...(brand.supportUrl === "" ? {} : { support: brand.supportUrl }),
        // The default brand is also what a request that failed looks like.
        ...(lost ? { ...before.brand, name: before.name } : {}),
      });
      const runtimes = await Promise.all(
        accounts.map(async (account) => {
          const runtime = { account, client, fetchImpl, live: connection.live === true };
          return { ...runtime, mail: await loadAccountMail(runtime) };
        }),
      );
      if (!current()) return [];
      this.retries.delete(id);
      this.setTrouble(id, undefined);
      onAccounts?.(accounts);
      return runtimes;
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
    const request = this.listRequest;
    const { view } = this.state;
    const heard = [...news].flatMap((one) => this.runtimes.get(one) ?? []);
    await this.reloadFolders(heard);
    await Promise.all(
      heard
        .filter((runtime) => this.activeRuntimes(view).includes(runtime))
        .map(async (runtime) => {
          const top = await this.fetchPage(runtime, view, 0).catch(() => undefined);
          const before = this.pages.get(runtime.account.key);
          // A list that changed meanwhile has asked for itself.
          if (top === undefined || request !== this.listRequest || this.writing > 0) return;
          this.pages.set(runtime.account.key, before === undefined ? top : keepingSame(before, withNewTop(before, top)));
          this.publish();
        }),
    );
  }

  /** From here on the reader has this for an account, and not only its server. */
  keep(reading: Reading): void {
    this.readings.set(accountKey(reading.ref), reading);
  }

  /** Where the reader has the messages of an account from. Undefined: there is no way to have them. */
  reading(key: AccountKey): Reading | undefined {
    const kept = this.readings.get(key);
    const trouble = kept === undefined ? undefined : this.state.trouble[kept.ref.signInId]?.kind;
    // A session that ended shows nothing of what it left on the phone.
    if (kept !== undefined && (trouble === undefined || trouble === "unreachable")) return kept;
    const runtime = this.runtimes.get(key);
    return runtime === undefined ? undefined : new NetworkReading(runtime.account.ref, runtime.client);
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
  async setImagesPolicy(key: AccountKey, imagesPolicy: ImagesPolicy): Promise<boolean> {
    const runtime = this.runtimes.get(key);
    const before = this.state.mail[key];
    if (runtime === undefined || before === undefined) return false;
    const paint = (policy: ImagesPolicy): void => {
      const mail = this.state.mail[key];
      if (mail !== undefined) this.patch({ mail: { ...this.state.mail, [key]: { ...mail, imagesPolicy: policy } } });
    };
    paint(imagesPolicy);
    try {
      await savePrefs(runtime.client, runtime.account.ref.accountId, { imagesPolicy });
      return true;
    } catch {
      paint(before.imagesPolicy);
      return false;
    }
  }

  private activeRuntimes(view: View): readonly AccountRuntime[] {
    if (view.kind === "allInboxes") {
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
    this.patch({ view, list: LOADING, selection: NO_SELECTION });
    await this.reload();
  }

  async refresh(): Promise<void> {
    this.patch({ list: { ...this.state.list, refreshing: true } });
    await this.reopen();
    await Promise.all([this.reload(), this.reloadFolders()]);
  }

  private async reload(): Promise<void> {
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
      runtimes.map(async (runtime) => [runtime.account.key, await this.fetchPage(runtime, view, 0)] as const),
    );
    if (request !== this.listRequest) return;
    const pages = answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
    const failed = answers.find((answer) => answer.status === "rejected");
    // Of several accounts, those that answered are shown.
    if (pages.length > 0) {
      this.pages = new Map(pages);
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
        },
      });
    }
  }

  async loadMore(): Promise<void> {
    if (this.loadingMore || !this.state.list.more) return;
    this.loadingMore = true;
    const request = this.listRequest;
    const { view } = this.state;
    try {
      const next = await Promise.all(
        this.activeRuntimes(view).map(async (runtime) => {
          const page = this.pages.get(runtime.account.key);
          if (page?.more !== true) return undefined;
          return [
            runtime.account.key,
            page,
            await this.fetchPage(runtime, view, page.position),
          ] as const;
        }),
      );
      if (request !== this.listRequest) return;
      for (const item of next) {
        if (item === undefined) continue;
        const [key, before, page] = item;
        const known = new Set(before.rows.map((row) => row.key));
        const fresh = page.rows.filter((row) => !known.has(row.key));
        this.pages.set(key, { ...page, rows: [...before.rows, ...fresh] });
      }
      this.publish();
    } catch {
      // The rows on screen are still good. Scrolling again asks again.
    } finally {
      this.loadingMore = false;
    }
  }

  private async fetchPage(
    { account, client }: AccountRuntime,
    view: View,
    position: number,
  ): Promise<Page> {
    const mailboxes = this.mailboxes(account.key);
    const filter = filterFor(view, mailboxes);
    if (filter === undefined) return { rows: [], position: 0, more: false };
    const { accountId } = account.ref;
    const page = await queryEmails(client, accountId, filter, {
      limit: PAGE_SIZE,
      position,
      collapseThreads: true,
    });

    // The query brings the newest message of each conversation and the ids of
    // the rest. Who took part, and whether an older one is unread, needs them.
    const present = new Set(page.ids);
    const others = page.threads
      .filter((thread) => thread.emailIds.length > 1)
      .flatMap((thread) => thread.emailIds)
      .filter((id) => !present.has(id));
    // An unread row names its attachment. The list properties of the core leave
    // file names out because they cost the server more, so only those are asked.
    const withFiles = page.emails.filter((email) => email.hasAttachment === true && !isSeen(email));
    const [older, files] = await Promise.all([
      fetchEmailsByIds(client, accountId, others),
      withFiles.length === 0
        ? []
        : refetchEmails(
            client,
            accountId,
            withFiles.map((email) => email.id),
            ["id", "attachments"],
          ).catch(() => []),
    ]);
    const attachments = new Map(files.map((email) => [email.id, email.attachments]));
    const newest = page.emails.map((email) => {
      const named = attachments.get(email.id);
      return named === undefined ? email : { ...email, attachments: named };
    });
    const members = [...newest, ...older];
    const byThread = new Map<string, Email[]>();
    for (const email of members) {
      const thread = byThread.get(email.threadId ?? email.id);
      if (thread === undefined) byThread.set(email.threadId ?? email.id, [email]);
      else thread.push(email);
    }

    const hidden = hiddenMailboxes(view, mailboxes);
    return {
      rows: newest
        .filter((email) => !Object.keys(email.mailboxIds ?? {}).some((id) => hidden.has(id)))
        .map((email) => makeRow(account.key, email, byThread.get(email.threadId ?? email.id) ?? [])),
      position: position + page.ids.length,
      more: page.total === undefined ? page.ids.length === PAGE_SIZE : position + page.ids.length < page.total,
    };
  }

  /** Puts the accounts' pages together, newest first. */
  private publish(error?: ApiErrorKind): void {
    const pages = [...this.pages.values()];
    this.patch({
      list: {
        status: "ready",
        rows: mergePages(pages),
        more: pages.some((page) => page.more),
        refreshing: false,
        error,
      },
    });
  }

  private async reloadFolders(runtimes: readonly AccountRuntime[] = this.liveRuntimes()): Promise<void> {
    const entries = await Promise.all(
      runtimes.map(async (runtime) => {
        try {
          const { key } = runtime.account;
          return [key, same(this.state.mail[key], await loadAccountMail(runtime))] as const;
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

  clearSelection(): void {
    if (this.state.selection.size > 0) this.patch({ selection: NO_SELECTION });
  }

  /** The conversations an action from the top bar applies to. */
  selectedRows(): readonly Row[] {
    return this.state.list.rows.filter((row) => this.state.selection.has(row.key));
  }

  /** How many messages deleting these erases: those in Trash, for somebody looking at it. Ask first. */
  erases(rows: readonly Row[]): number {
    const { view } = this.state;
    if (view.kind !== "mailbox") return 0;
    return rows.reduce((sum, row) => {
      const folder = mailboxOf(view, this.mailboxes(row.account));
      return folder?.role === "trash" ? sum + row.messages.filter((email) => email.mailboxIds?.[folder.id] === true).length : sum;
    }, 0);
  }

  /**
   * Applies an action at once on screen, then on the server.
   *
   * If the server refuses, the list goes back to how it was and the failure is
   * announced. Archiving and deleting leave an offer to undo.
   */
  async act(action: RowAction, rows: readonly Row[]): Promise<void> {
    if (rows.length === 0) return;
    const { view } = this.state;
    const jobs = rows.flatMap((row) => {
      const job = this.jobFor(action, row, view);
      return job === undefined ? [] : [job];
    });
    if (jobs.length === 0) return;

    const leaves = action === "archive" || action === "delete";
    const before = new Map(jobs.map(({ row }) => [row.key, row]));
    if (leaves) {
      this.removeRows(new Set(before.keys()));
      this.offerUndo(action, jobs);
    } else {
      this.replaceRows(new Map(jobs.map(({ row }) => [row.key, paint(action, row)])));
    }
    this.clearSelection();

    const offer = this.undoCount;
    this.writing += 1;
    try {
      const outcomes = await Promise.all(jobs.map((job) => job.run()));
      if (outcomes.some(hasFailures)) throw new Error("the server refused");
    } catch {
      if (leaves) this.insertRows([...before.values()]);
      else this.replaceRows(before);
      this.patch({
        failedAction: this.state.failedAction + 1,
        ...(leaves && this.state.undo?.id === offer ? { undo: undefined } : {}),
      });
    }
    await this.settled();
  }

  /** A change reached the server, or did not. What it announced meanwhile is read now. */
  private async settled(): Promise<void> {
    this.writing -= 1;
    const [key] = this.news;
    if (this.writing === 0 && key !== undefined) await this.hear(key);
    else await this.reloadFolders();
  }

  /** The reader marked these as read; the list and the counters follow. */
  noteRead(account: AccountKey, ids: readonly string[]): void {
    const read = new Set(ids);
    this.mapPages((rows, key) =>
      key !== account
        ? rows
        : rows.map((row) => {
            if (!row.messages.some((email) => read.has(email.id))) return row;
            return mapEmails(row, (email) =>
              read.has(email.id) ? withKeyword(email, "$seen", true) : email,
            );
          }),
    );
    void this.reloadFolders();
  }

  private jobFor(action: RowAction, row: Row, view: View): Job | undefined {
    const runtime = this.runtimes.get(row.account);
    if (runtime === undefined) return undefined;
    const { client, account } = runtime;
    const { accountId } = account.ref;
    const mailboxes = this.mailboxes(row.account);
    const ids = (emails: readonly Email[]): string[] => emails.map((email) => email.id);

    switch (action) {
      case "archive":
      case "delete": {
        const origin = mailboxOf(view, mailboxes) ?? folderOf(row.latest, mailboxes);
        const archive = byRole(mailboxes, "archive");
        const forever = view.kind === "mailbox" && origin?.role === "trash";
        if (origin === undefined || (action === "archive" && archive === undefined)) return undefined;
        // Only what is in this folder moves: my own replies stay in Sent.
        const here = ids(row.messages.filter((email) => email.mailboxIds?.[origin.id] === true));
        const message: MessageAction =
          action === "archive"
            ? { kind: "archive", ids: here, mailboxId: archive?.id ?? "" }
            : deletion(here, byRole(mailboxes, "trash")?.id, forever);
        const inverse = inverseActionFor(message, origin.id, {
          wasPermanent: action === "delete" && forever,
        });
        return {
          row,
          run: () =>
            action === "delete"
              ? deleteMessages(client, accountId, here, { trashMailboxId: message.mailboxId, forever })
              : moveMessages(client, accountId, here, message.mailboxId ?? ""),
          ...(inverse?.mailboxId !== undefined
            ? { undo: () => moveMessages(client, accountId, inverse.ids, inverse.mailboxId ?? "") }
            : {}),
        };
      }
      case "markRead":
        return {
          row,
          run: () =>
            setKeyword(client, accountId, ids(row.messages.filter((e) => !isSeen(e))), "$seen", true),
        };
      case "markUnread":
        return { row, run: () => setKeyword(client, accountId, [row.latest.id], "$seen", false) };
      case "star":
        return { row, run: () => setKeyword(client, accountId, [row.latest.id], "$flagged", true) };
      case "unstar":
        return {
          row,
          run: () =>
            setKeyword(client, accountId, ids(row.messages.filter(isFlagged)), "$flagged", false),
        };
    }
  }

  private offerUndo(kind: UndoOffer["kind"], jobs: readonly Job[]): void {
    const reversible = jobs.filter((job) => job.undo !== undefined);
    if (reversible.length === 0) return;
    this.undoCount += 1;
    this.patch({ undo: { id: this.undoCount, kind, count: reversible.length } });
    const { view, active } = this.state;
    this.undoWork = async () => {
      const outcomes = await Promise.all(reversible.flatMap((job) => job.undo?.() ?? []));
      if (outcomes.some(hasFailures)) {
        throw new Error("the server refused");
      }
      // Back into the list they left; another list has to ask.
      if (sameView(view, this.state.view) && active === this.state.active) {
        this.insertRows(reversible.map((job) => job.row));
      } else {
        await this.reload();
      }
    };
  }

  async undo(): Promise<void> {
    const work = this.undoWork;
    this.undoWork = undefined;
    this.patch({ undo: undefined });
    if (work === undefined) return;
    this.writing += 1;
    try {
      await work();
    } catch {
      this.patch({ failedAction: this.state.failedAction + 1 });
    }
    await this.settled();
  }

  /** The offer expired, or was dismissed. */
  dismissUndo(id: number): void {
    if (this.state.undo?.id !== id) return;
    this.undoWork = undefined;
    this.patch({ undo: undefined });
  }

  private removeRows(keys: ReadonlySet<string>): void {
    this.mapPages((rows) => rows.filter((row) => !keys.has(row.key)));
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

interface Job {
  readonly row: Row;
  readonly run: () => ReturnType<typeof moveMessages>;
  readonly undo?: () => ReturnType<typeof moveMessages>;
}

/** The row as it will be once the server has done it. */
function paint(action: RowAction, row: Row): Row {
  return mapEmails(row, (email) => {
    const newest = email.id === row.latest.id;
    switch (action) {
      case "markRead":
        return withKeyword(email, "$seen", true);
      case "markUnread":
        return newest ? withKeyword(email, "$seen", false) : email;
      case "star":
        return newest ? withKeyword(email, "$flagged", true) : email;
      case "unstar":
        return withKeyword(email, "$flagged", false);
      default:
        return email;
    }
  });
}

function mapEmails(row: Row, change: (email: Email) => Email): Row {
  const messages = row.messages.map(change);
  const latest = messages.find((email) => email.id === row.latest.id) ?? row.latest;
  return { ...row, messages, latest };
}

const withKeyword = (email: Email, keyword: string, value: boolean): Email => ({
  ...email,
  keywords: { ...email.keywords, [keyword]: value },
});

function folderOf(email: Email, mailboxes: readonly Mailbox[]): Mailbox | undefined {
  return mailboxes.find((mailbox) => email.mailboxIds?.[mailbox.id] === true);
}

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

function keepingSame(before: Page, next: Page): Page {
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
    : { rows: [...top.rows, ...older], position: top.position + older.length, more: before.more };
}

async function loadAccountMail({ account, client }: Pick<AccountRuntime, "account" | "client">): Promise<AccountMail> {
  const { accountId } = account.ref;
  const mailboxes = await fetchMailboxes(client, accountId);
  const session = client.currentSession;
  // Labels and their colours are a nicety: without them the mail still reads.
  const [{ labels, ...prefs }, scheduled, identities] = await Promise.all([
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
  ]);
  return {
    mailboxes,
    labels,
    snoozeMailboxName: snoozeMailboxName(session),
    scheduled,
    ownName: identities?.[0]?.name || account.address,
    identities,
    ...prefs,
  };
}

const chosen = ({
  imagesPolicy,
  signatures,
  undoSendSeconds,
}: Prefs): Pick<AccountMail, "imagesPolicy" | "signatures" | "undoSeconds"> => ({
  imagesPolicy,
  signatures,
  undoSeconds: undoSendSeconds,
});
