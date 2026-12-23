import { JmapClient } from "@muu/core/api/jmap";
import { apiErrorFromThrown, type ApiErrorKind } from "@muu/core/api/errors";
import { mergeBranding } from "@muu/core/branding/branding";
import { type MessageAction } from "@muu/core/mail/actions";
import { fetchEmailsByIds, fetchMailboxes, queryEmails } from "@muu/core/mail/api";
import { isLabelKeyword } from "@muu/core/mail/labels";
import {
  deriveLabels,
  metadataFromPrefs,
  type Label,
} from "@muu/core/mail/labelStore";
import { fetchPrefs, sessionHasPrefs } from "@muu/core/mail/prefs";
import { fetchScheduled } from "@muu/core/mail/scheduled";
import { snoozeMailboxName } from "@muu/core/mail/triage";
import { isFlagged, isSeen, type Email, type Mailbox } from "@muu/core/mail/types";
import { inverseActionFor } from "@muu/core/mail/undo";
import { destroyMessages, fetchIdentities, hasFailures, moveMessages, refetchEmails, setKeyword } from "@muu/core/mail/write";

import { accountsOf, type Account, type AccountBrand, type AccountKey, type SignIn } from "./accounts";
import { compareRows, makeRow, type Row } from "./rows";
import { byRole, filterFor, hiddenMailboxes, INBOX, mailboxOf, sameView, type View } from "./view";

/** How a sign-in reaches its server. The demonstration hands in its own. */
export interface Connection {
  readonly signIn: SignIn;
  readonly fetchImpl: typeof fetch;
  /** Sent as a bearer credential. The app never holds a password (P3). */
  readonly token: string;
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

interface AccountRuntime {
  readonly account: Account;
  readonly client: JmapClient;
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
    view: INBOX,
    list: LOADING,
    selection: NO_SELECTION,
    failedAction: 0,
  };
  private readonly listeners = new Set<() => void>();
  private readonly runtimes = new Map<AccountKey, AccountRuntime>();
  private pages = new Map<AccountKey, Page>();
  /** Each list request takes a number; an answer to an old one is dropped. */
  private listRequest = 0;
  private loadingMore = false;
  private undoCount = 0;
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

  /** Opens every sign-in, then the first account's inbox. */
  async start(connections: readonly Connection[]): Promise<void> {
    this.runtimes.clear();
    this.pages.clear();
    this.undoWork = undefined;
    try {
      const opened = await Promise.all(connections.map((connection) => this.open(connection)));
      const accounts = opened.flat();
      for (const runtime of accounts) this.runtimes.set(runtime.account.key, runtime);
      const mail = Object.fromEntries(
        await Promise.all(
          accounts.map(async (runtime) => [runtime.account.key, await loadAccountMail(runtime)] as const),
        ),
      );
      this.patch({
        ready: true,
        startError: undefined,
        accounts: accounts.map(({ account }) => account),
        active: accounts[0]?.account.key,
        mail,
        selection: NO_SELECTION,
        undo: undefined,
      });
      await this.show(INBOX, true);
    } catch (error) {
      this.patch({ ready: false, startError: apiErrorFromThrown(error).kind });
    }
  }

  private async open({ signIn, fetchImpl, token, glyph }: Connection): Promise<AccountRuntime[]> {
    const client = new JmapClient({ token }, { baseUrl: signIn.server, fetchImpl });
    const session = await client.fetchSession();
    // Public, and optional: a server without a brand is shown by its initials.
    const brand = mergeBranding(
      await fetchImpl(`${signIn.server}/branding`).then(
        (response) => (response.ok ? response.json() : undefined),
        () => undefined,
      ),
    );
    return accountsOf(signIn, session, {
      ...(brand.isDefault ? {} : { name: brand.name }),
      primary: brand.colors.primary,
      onPrimary: brand.colors.onPrimary,
      glyph,
    }).map((account) => ({ account, client }));
  }

  client(key: AccountKey): JmapClient | undefined {
    return this.runtimes.get(key)?.client;
  }

  account(key: AccountKey | undefined): Account | undefined {
    return key === undefined ? undefined : this.runtimes.get(key)?.account;
  }

  private activeRuntimes(view: View): readonly AccountRuntime[] {
    if (view.kind === "allInboxes") return [...this.runtimes.values()];
    const active = this.state.active === undefined ? undefined : this.runtimes.get(this.state.active);
    return active === undefined ? [] : [active];
  }

  mailboxes(key: AccountKey): readonly Mailbox[] {
    return this.state.mail[key]?.mailboxes ?? [];
  }

  async switchAccount(key: AccountKey): Promise<void> {
    if (!this.runtimes.has(key)) return;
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
    await Promise.all([this.reload(), this.reloadFolders()]);
  }

  private async reload(): Promise<void> {
    const request = ++this.listRequest;
    const { view } = this.state;
    try {
      const pages = new Map(
        await Promise.all(
          this.activeRuntimes(view).map(
            async (runtime) => [runtime.account.key, await this.fetchPage(runtime, view, 0)] as const,
          ),
        ),
      );
      if (request !== this.listRequest) return;
      this.pages = pages;
      this.publish();
    } catch (error) {
      if (request !== this.listRequest) return;
      const { kind } = apiErrorFromThrown(error);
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
  private publish(): void {
    const pages = [...this.pages.values()];
    this.patch({
      list: {
        status: "ready",
        rows: mergePages(pages),
        more: pages.some((page) => page.more),
        refreshing: false,
      },
    });
  }

  private async reloadFolders(): Promise<void> {
    const entries = await Promise.all(
      [...this.runtimes.values()].map(async (runtime) => {
        try {
          return [runtime.account.key, await loadAccountMail(runtime)] as const;
        } catch {
          return undefined;
        }
      }),
    );
    this.patch({
      mail: { ...this.state.mail, ...Object.fromEntries(entries.filter((entry) => entry !== undefined)) },
    });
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
    await this.reloadFolders();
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
        if (origin === undefined || (action === "archive" && archive === undefined)) return undefined;
        // Only what is in this folder moves: my own replies stay in Sent.
        const here = ids(row.messages.filter((email) => email.mailboxIds?.[origin.id] === true));
        const message: MessageAction =
          action === "archive"
            ? { kind: "archive", ids: here, mailboxId: archive?.id ?? "" }
            : { kind: "delete", ids: here };
        const inverse = inverseActionFor(message, origin.id, {
          wasPermanent: action === "delete" && origin.role === "trash",
        });
        return {
          row,
          run: () =>
            message.mailboxId === undefined
              ? destroyMessages(client, accountId, here)
              : moveMessages(client, accountId, here, message.mailboxId),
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
    try {
      await work();
    } catch {
      this.patch({ failedAction: this.state.failedAction + 1 });
    }
    await this.reloadFolders();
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

async function loadAccountMail({ account, client }: AccountRuntime): Promise<AccountMail> {
  const { accountId } = account.ref;
  const mailboxes = await fetchMailboxes(client, accountId);
  const session = client.currentSession;
  // Labels and their colours are a nicety: without them the mail still reads.
  const [labels, scheduled, identities] = await Promise.all([
    sessionHasPrefs(session, accountId)
      ? fetchPrefs(client, accountId).then(
          ({ prefs }) => {
            const metadata = metadataFromPrefs(prefs.labels);
            const known = Object.keys(metadata).filter(isLabelKeyword);
            return deriveLabels([], { known, metadata });
          },
          () => [],
        )
      : Promise.resolve([]),
    fetchScheduled(client, accountId, { now: Date.now(), undoWindowSeconds: 30 }).then(
      (sends) => sends.length,
      () => 0,
    ),
    fetchIdentities(client, accountId).catch(() => []),
  ]);
  return {
    mailboxes,
    labels,
    snoozeMailboxName: snoozeMailboxName(session),
    scheduled,
    ownName: identities[0]?.name || account.address,
  };
}
