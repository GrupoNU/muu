import { apiErrorFromThrown } from "@muu/core/api/errors";
import type { Email, Mailbox } from "@muu/core/mail/types";

import type { Below, Conversation, MailRows, Walk } from "../store/mail";
import type { AccountKey } from "./accounts";
import { makeRow, type Row } from "./rows";
import { byRole, hiddenMailboxes, type View } from "./view";

/** Some conversations of a view, newest first. */
export interface Page {
  readonly rows: readonly Row[];
  /** Conversations asked for so far, hidden ones included. */
  readonly position: number;
  readonly more: boolean;
}
type After = { readonly row: Row; readonly position: number } | undefined;

export interface Pages {
  page(view: View, after: After, count: number): Promise<Page>;
}

export interface StoredPagesOptions {
  readonly account: AccountKey;
  readonly network: Pages;
  /** Rejects while the copy cannot be used: then this is the network and nothing else. */
  readonly copy: () => Promise<MailRows>;
  readonly mailboxes: () => readonly Mailbox[];
  /** What these are now, and which of them the server says that are not there. */
  readonly ask: (ids: readonly string[]) => Promise<{ readonly emails: readonly Email[]; readonly notFound: readonly string[] }>;
  /** The conversation as the view shows it. */
  readonly shown?: (view: View, row: Row) => Row | undefined;
}

/** More than this that a page did not bring is for the rounds of the store, and not for a page. */
const MOST_ASKED = 500;

/**
 * The list of one account, with its copy on the phone behind it (docs/specs/L2-mobile-store.md
 * §4.3, §12.1). Until the rounds of the store keep the copy equal to the server, the server
 * is asked first and what it says is kept; without an answer, the list is what is on the phone.
 */
export class StoredPages implements Pages {
  constructor(private readonly options: StoredPagesOptions) {}

  async page(view: View, after: After, count: number): Promise<Page> {
    let page: Page;
    try {
      page = await this.options.network.page(view, after, count);
    } catch (thrown) {
      const { kind } = apiErrorFromThrown(thrown);
      // An answer that says no is an answer: a session that ended shows no mail.
      if (kind !== "network" && kind !== "server-error" && kind !== "rate-limited") throw thrown;
      const stored = await this.stored(view, after, count).catch(() => undefined);
      if (stored === undefined || (stored.rows.length === 0 && after === undefined)) throw thrown;
      return stored;
    }
    // The list does not wait for the disk, nor fails because of it.
    void this.keep(view, after, page).catch(() => undefined);
    return page;
  }

  /** What there is on the phone, at once. Undefined for a view that it cannot answer. */
  async stored(view: View, after: After, count: number): Promise<Page | undefined> {
    const walk = walkOf(view, this.options.mailboxes());
    if (walk === undefined) return undefined;
    const copy = await this.options.copy();
    const found = await copy.page(walk, after?.row.latest, count);
    const { account, shown } = this.options;
    const rowOf = ({ latest, messages }: Conversation): Row | undefined => {
      const row = makeRow(account, latest, messages);
      return shown === undefined ? row : shown(view, row);
    };
    return {
      rows: found.map(rowOf).filter((row) => row !== undefined),
      position: (after?.position ?? 0) + found.length,
      more: found.length === count,
    };
  }

  /** Writes what a page brought, and looks again at what it should have brought and did not. */
  async keep(view: View, after: After, { rows, more }: Page): Promise<void> {
    const { mailboxes, ask } = this.options;
    const copy = await this.options.copy();
    const emails = rows.flatMap(({ messages }) => messages);
    await copy.write({ emails });
    const walk = walkOf(view, mailboxes());
    if (walk?.kind !== "folder" || after !== undefined) return;
    const oldest: Below | undefined = more ? rows.at(-1)?.latest : undefined;
    if (more && oldest === undefined) return;
    const brought = new Set(emails.map(({ id }) => id));
    const missing = (await copy.idsFrom(walk.mailboxId, oldest)).filter((id) => !brought.has(id)).slice(0, MOST_ASKED);
    if (missing.length === 0) return;
    // Not having come is not a proof of anything. The server says where each one is.
    const { emails: moved, notFound } = await ask(missing);
    const asked = new Set(missing);
    await copy.write({ emails: moved, gone: notFound.filter((id) => asked.has(id)) });
  }
}

/** How the store walks a view. Undefined: it cannot, as with a search for now. */
export function walkOf(view: View, mailboxes: readonly Mailbox[]): Walk | undefined {
  const inbox = byRole(mailboxes, "inbox")?.id;
  const hidden = [...hiddenMailboxes(view, mailboxes)];
  switch (view.kind) {
    case "inbox":
    case "allInboxes":
      return inbox === undefined ? undefined : { kind: "folder", mailboxId: inbox };
    case "mailbox":
      return { kind: "folder", mailboxId: view.mailboxId };
    case "starred":
      return inbox === undefined ? undefined : { kind: "keyword", keyword: "$flagged", mailboxId: inbox, hidden };
    case "label":
      return { kind: "keyword", keyword: view.keyword, hidden };
    case "allMail":
      return { kind: "all", hidden };
    case "search":
      return undefined;
  }
}
