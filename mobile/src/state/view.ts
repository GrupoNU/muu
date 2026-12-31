import type { MailFilter } from "@muu/core/mail/api";
import { hasKeyword } from "@muu/core/mail/labels";
import type { Email, Mailbox, MailboxRole } from "@muu/core/mail/types";

import type { Row } from "./rows";
import { planOf, type SearchView } from "./search";

/** What the list is showing. */
export type View =
  | { readonly kind: "inbox" }
  /** The inboxes of every account, together. */
  | { readonly kind: "allInboxes" }
  | { readonly kind: "mailbox"; readonly mailboxId: string }
  | { readonly kind: "starred" }
  | { readonly kind: "allMail" }
  | { readonly kind: "label"; readonly keyword: string }
  | SearchView;

export const INBOX: View = { kind: "inbox" };

/**
 * The query one account answers for a view, or undefined when that account
 * has nothing to ask (it has no inbox, for example).
 */
export function filterFor(view: View, mailboxes: readonly Mailbox[]): MailFilter | undefined {
  const inbox = byRole(mailboxes, "inbox")?.id;
  switch (view.kind) {
    case "inbox":
    case "allInboxes":
      return inbox === undefined ? undefined : { kind: "mailbox", mailboxId: inbox };
    case "mailbox":
      return { kind: "mailbox", mailboxId: view.mailboxId };
    case "starred":
      // The server answers "starred" inside one folder only (mail/api.ts).
      return inbox === undefined ? undefined : { kind: "starred", mailboxId: inbox };
    case "allMail":
      return { kind: "all" };
    case "label":
      return { kind: "label", keyword: view.keyword };
    case "search": {
      const { filter } = planOf(view, mailboxes);
      return filter === undefined ? undefined : { kind: "query", filter };
    }
  }
}

/** The folder a view stands in, which is where Undo puts a message back. */
export function mailboxOf(view: View, mailboxes: readonly Mailbox[]): Mailbox | undefined {
  switch (view.kind) {
    case "inbox":
    case "allInboxes":
    case "starred":
      return byRole(mailboxes, "inbox");
    case "mailbox":
      return mailboxes.find((mailbox) => mailbox.id === view.mailboxId);
    case "search": {
      const { scopedMailboxId } = planOf(view, mailboxes);
      return scopedMailboxId === undefined ? undefined : mailboxes.find(({ id }) => id === scopedMailboxId);
    }
    default:
      return undefined;
  }
}

/**
 * Whether archiving means anything here. The folders that are already an ending
 * are out. Where no folder is shown it is for what is still in the inbox, and
 * that is for each conversation to say.
 */
export function canArchive(view: View, mailboxes: readonly Mailbox[]): boolean {
  if (byRole(mailboxes, "archive") === undefined) return false;
  const mailbox = mailboxOf(view, mailboxes);
  if (mailbox === undefined) return view.kind !== "mailbox";
  return mailbox.role === null || mailbox.role === "inbox";
}

/**
 * The conversation as this view shows it, or undefined when nothing of it is here
 * any more. The newest message that is here stands for it. What is in Trash or in
 * Spam is no part of it, except for somebody who is looking there.
 */
export function shownIn(view: View, mailboxes: readonly Mailbox[], row: Row): Row | undefined {
  const folder = mailboxOf(view, mailboxes)?.id;
  const apart = view.kind === "search" && planOf(view, mailboxes).includesEverything ? [] : [byRole(mailboxes, "trash")?.id, byRole(mailboxes, "junk")?.id];
  const isIn = (email: Email, id: string | undefined): boolean => id !== undefined && email.mailboxIds?.[id] === true;
  const isApart = (email: Email): boolean => apart.some((id) => isIn(email, id));
  const isHere = (email: Email): boolean => {
    if (folder !== undefined) return isIn(email, folder);
    if (Object.keys(email.mailboxIds ?? {}).length === 0 || isApart(email)) return false;
    return view.kind !== "label" || hasKeyword(email.keywords, view.keyword);
  };
  const current = row.messages.find(({ id }) => id === row.latest.id) ?? row.latest;
  const latest = isHere(current) ? current : row.messages.findLast(isHere);
  if (latest === undefined) return undefined;
  const messages = row.messages.filter((email) => isHere(email) || (!isApart(email) && Object.keys(email.mailboxIds ?? {}).length > 0));
  return latest === row.latest && messages.length === row.messages.length ? row : { ...row, latest, messages };
}

/** "All mail" and search leave out what was thrown away, as Gmail does, unless it is asked for. */
export function hiddenMailboxes(view: View, mailboxes: readonly Mailbox[]): ReadonlySet<string> {
  if (view.kind !== "allMail" && view.kind !== "search" && view.kind !== "label") return new Set();
  if (view.kind === "search") {
    const { includesEverything, scopedMailboxId } = planOf(view, mailboxes);
    if (includesEverything || scopedMailboxId !== undefined) return new Set();
  }
  return new Set(
    mailboxes
      .filter((mailbox) => mailbox.role === "trash" || mailbox.role === "junk")
      .map((mailbox) => mailbox.id),
  );
}

export function byRole(mailboxes: readonly Mailbox[], role: MailboxRole): Mailbox | undefined {
  return mailboxes.find((mailbox) => mailbox.role === role);
}

export const sameView = (a: View, b: View): boolean => JSON.stringify(a) === JSON.stringify(b);

