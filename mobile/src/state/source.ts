import { apiErrorFromThrown } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import { isTemporary, pause, type Pause } from "@muu/core/api/patience";
import { fetchEmailsByIds, fetchMailboxes, queryEmails } from "@muu/core/mail/api";
import { fetchSnippets, type SearchSnippet } from "@muu/core/mail/snippet";
import { isSeen, type Email, type Mailbox } from "@muu/core/mail/types";
import { carryOut, inverseOf, isFolderGone, isRepeatable, type Wish } from "@muu/core/mail/wishes";
import { refetchEmails } from "@muu/core/mail/write";

import type { AccountKey } from "./accounts";
import type { OnPhone } from "./foundHere";
import { makeRow, type Row } from "./rows";
import { planOf, type SearchView } from "./search";
import { filterFor, hiddenMailboxes, shownIn, type View } from "./view";

/** Some conversations of a view, newest first. */
export interface Page {
  readonly rows: readonly Row[];
  /** Conversations asked for so far, hidden ones included. */
  readonly position: number;
  readonly more: boolean;
  /** Of a search: its server did not answer, and the phone did. What it looked through. */
  readonly onPhone?: OnPhone | undefined;
}

export type ActionId = number;

export interface Outcome {
  /** The messages the server did not want to change; of muting, the conversations. */
  readonly refused: readonly string[];
  /** Nothing was done to these: another device moved them before, or they are not anywhere any more. */
  readonly missed: readonly string[];
  /** They were refused because the folder they had to go to is not there. */
  readonly folderGone: boolean;
  /** Nobody answered, or not in time: it may have been done. */
  readonly lost: boolean;
}

export interface Acted {
  readonly id: ActionId;
  /** {@link MailSource.undo} can take it back. */
  readonly reversible: boolean;
  /** Never rejects. */
  readonly settled: Promise<Outcome>;
}

/**
 * Where the list of one account reads from, and where its actions go.
 *
 * Today it is the network. Epic M6 puts the store of the phone behind the same
 * calls (keptMail.ts, docs/specs/L2-mobile-store.md §12.1): a row then comes from
 * the disk, with what was done here already on it.
 */
export interface MailSource {
  /**
   * After the last row there is; `position` is for who counts instead of looking for it.
   *
   * A search is for the server, and for the phone when nobody answers: then the page says so,
   * and whoever goes on asks for the next ones with `onPhone`. Two answers are never mixed.
   */
  page(view: View, after: { readonly row: Row | undefined; readonly position: number } | undefined, count: number, onPhone?: boolean): Promise<Page>;
  /**
   * It reads from the phone and stores what is done: `settled` is for the disk and not for its
   * server, that may have it days later.
   */
  readonly isKept?: boolean;
  /** There is news on the server, or the person asks: what is read once this resolves has it, if it answered. */
  heed?(): Promise<unknown>;
  /** The phone cannot follow its server now: whoever has news asks the server for them. */
  readonly isStuck?: boolean;
  /** Messages that came from somewhere else, with what was done here and their server does not have. */
  painted?(emails: readonly Email[]): Promise<readonly Email[]>;
  /** The same for what a server says of the whole account. */
  triage?<T extends Triage>(said: T): T;
  /** In the order they were made. `before`: the messages as the person saw them. */
  act(wishes: readonly Wish[], before: readonly Email[]): Acted;
  /** Undefined: there is no way back, or it is too late to know it. */
  undo(id: ActionId): Promise<Outcome> | undefined;
  /** These conversations as they are now, each undefined if this view has nothing of it any more. Rejects when nobody answers. */
  again(view: View, rows: readonly Row[]): Promise<ReadonlyMap<string, Row | undefined>>;
  /** Where the words of a search are in these. Never rejects: without them a result is still a result. */
  marks(view: SearchView, rows: readonly Row[], onPhone?: boolean): Promise<readonly SearchSnippet[]>;
}

/** Pages in a row where nothing can be shown, before giving what there is. */
const EMPTY_PAGES = 4;
/** How long to wait before asking again for what nobody answered. */
const PAUSES_MS = [1_000, 4_000];
/** Actions whose way back is remembered. The bar offers one, and reading mail is an action too. */
const REMEMBERED = 100;

export interface Triage {
  readonly muted: readonly string[];
  readonly snoozes: Readonly<Record<string, string>>;
}

/** What the account has at a moment. */
export interface Known {
  readonly mailboxes: readonly Mailbox[];
  /** The folder of what is snoozed, once there is one. */
  readonly snoozed: string | undefined;
  /** What the server calls that folder. */
  readonly snoozedName: string | undefined;
  /** When each snoozed message comes back, by its id. */
  readonly hours: Readonly<Record<string, string>>;
  /** The conversations that are muted. */
  readonly muted: readonly string[];
}

interface Done {
  readonly wishes: readonly Wish[];
  readonly before: readonly Email[];
  readonly hours: Known["hours"];
}

export class NetworkSource implements MailSource {
  private line: Promise<unknown> = Promise.resolve();
  private count = 0;
  private readonly done = new Map<ActionId, Done>();

  constructor(
    private readonly key: AccountKey,
    private readonly client: JmapClient,
    private readonly accountId: string,
    /** As they are when something is asked, and not when this was made. */
    private readonly known: () => Known,
    private readonly wait: Pause = pause,
  ) {}

  act(wishes: readonly Wish[], before: readonly Email[]): Acted {
    const id = (this.count += 1);
    const { hours } = this.known();
    const done = { wishes, before, hours };
    this.done.set(id, done);
    this.done.delete(id - REMEMBERED);
    return { id, reversible: this.wayBack(done) !== undefined, settled: this.inLine(() => wishes) };
  }

  private wayBack({ wishes, before, hours }: Done): readonly Wish[] | undefined {
    return inverseOf(wishes, before, this.known().snoozed, hours);
  }

  undo(id: ActionId): Promise<Outcome> | undefined {
    const done = this.done.get(id);
    this.done.delete(id);
    if (done === undefined || this.wayBack(done) === undefined) return undefined;
    return this.inLine(() => this.stepsBack(done));
  }

  /** The folder of what is snoozed may have been made by the action itself, and nobody here has heard of it. */
  private async stepsBack(done: Done): Promise<readonly Wish[]> {
    const { snoozed, snoozedName } = this.known();
    if (snoozed !== undefined || !done.wishes.some(({ kind }) => kind === "snooze")) return this.wayBack(done) ?? [];
    const mailboxes = await fetchMailboxes(this.client, this.accountId);
    const folder = mailboxes.find(({ role, name }) => role === null && name === snoozedName)?.id;
    // Never made: nothing went there.
    return folder === undefined ? [] : (inverseOf(done.wishes, done.before, folder, done.hours) ?? []);
  }

  /** One after another: a star that is asked for again must not come after its removal. */
  private inLine(wishes: () => readonly Wish[] | Promise<readonly Wish[]>): Promise<Outcome> {
    const mine = this.line.then(async (): Promise<Outcome> => {
      const refused: string[] = [];
      const missed: string[] = [];
      let folderGone = false;
      let lost = false;
      const steps = await this.insist(async () => await wishes());
      for (const wish of steps ?? []) {
        const outcome = await this.insist((again) => carryOut(this.client, this.accountId, wish, { again }), isRepeatable(wish));
        if (outcome === undefined) {
          lost = true;
          // What comes after rests on it.
          break;
        }
        refused.push(...Object.keys(outcome.refused));
        missed.push(...outcome.elsewhere, ...outcome.gone);
        folderGone ||= isFolderGone(outcome);
      }
      return { refused, missed, folderGone, lost: lost || steps === undefined };
    });
    this.line = mine;
    return mine;
  }

  /** Undefined when nobody knows. */
  private async insist<T>(ask: (again: boolean) => Promise<T>, repeatable = true): Promise<T | undefined> {
    for (let tries = 0; ; tries += 1) {
      try {
        return await ask(tries > 0);
      } catch (thrown) {
        const error = apiErrorFromThrown(thrown);
        const delay = PAUSES_MS[tries];
        if (delay === undefined || !repeatable || !isTemporary(error)) return undefined;
        await this.wait(delay);
      }
    }
  }

  async again(view: View, rows: readonly Row[]): Promise<ReadonlyMap<string, Row | undefined>> {
    const ids = rows.flatMap(({ messages }) => messages.map((email) => email.id));
    const found = new Map((await fetchEmailsByIds(this.client, this.accountId, ids)).map((email) => [email.id, email]));
    const { mailboxes } = this.known();
    return new Map(
      rows.map((row) => {
        // The names of the files are not among what a list asks for.
        const messages = row.messages.flatMap((email) => {
          const now = found.get(email.id);
          return now === undefined ? [] : { ...email, ...now };
        });
        const latest = messages.find(({ id }) => id === row.latest.id) ?? messages.at(-1);
        return [row.key, latest === undefined ? undefined : shownIn(view, mailboxes, { ...row, messages, latest })];
      }),
    );
  }

  async marks(view: SearchView, rows: readonly Row[]): Promise<readonly SearchSnippet[]> {
    const { filter, hasWords } = planOf(view, this.known().mailboxes);
    if (filter == null || !hasWords) return [];
    return fetchSnippets(this.client, this.accountId, filter, rows.map(({ latest }) => latest.id)).catch(() => []);
  }

  async page(view: View, after: { readonly position: number } | undefined, count: number): Promise<Page> {
    let page = await this.onePage(view, after?.position ?? 0, count);
    // All of it was in Spam, for example. A list cannot be scrolled when it has nothing.
    for (let tries = 1; page.rows.length === 0 && page.more && tries < EMPTY_PAGES; tries += 1) {
      page = await this.onePage(view, page.position, count);
    }
    return page;
  }

  private async onePage(view: View, position: number, count: number): Promise<Page> {
    const { client, accountId } = this;
    const { mailboxes, muted } = this.known();
    const filter = filterFor(view, mailboxes);
    if (filter === undefined) return { rows: [], position: 0, more: false };
    const page = await queryEmails(client, accountId, filter, { limit: count, position, collapseThreads: true });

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
        : refetchEmails(client, accountId, withFiles.map((email) => email.id), ["id", "attachments"]).catch(() => []),
    ]);
    const attachments = new Map(files.map((email) => [email.id, email.attachments]));
    const newest = page.emails.map((email) => {
      const named = attachments.get(email.id);
      return named === undefined ? email : { ...email, attachments: named };
    });
    const byThread = new Map<string, Email[]>();
    for (const email of [...newest, ...older]) {
      const thread = byThread.get(email.threadId ?? email.id);
      if (thread === undefined) byThread.set(email.threadId ?? email.id, [email]);
      else thread.push(email);
    }

    const hidden = hiddenMailboxes(view, mailboxes);
    // No server looks for this: it is known here (`QueryGroup.muted`).
    const mutedOnly = view.kind === "search" ? planOf(view, mailboxes).mutedOnly : undefined;
    return {
      rows: newest
        .filter((email) => !Object.keys(email.mailboxIds ?? {}).some((id) => hidden.has(id)))
        .filter(({ threadId }) => mutedOnly === undefined || muted.includes(threadId ?? "") === mutedOnly)
        .flatMap((email) => shownIn(view, mailboxes, makeRow(this.key, email, byThread.get(email.threadId ?? email.id) ?? [])) ?? []),
      position: position + page.ids.length,
      more: page.total === undefined ? page.ids.length === count : position + page.ids.length < page.total,
    };
  }
}
