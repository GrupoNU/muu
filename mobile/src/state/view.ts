import type { MailFilter } from "@muu/core/mail/api";
import type { Mailbox, MailboxRole } from "@muu/core/mail/types";

/** What the list is showing. */
export type View =
  | { readonly kind: "inbox" }
  /** The inboxes of every account, together. */
  | { readonly kind: "allInboxes" }
  | { readonly kind: "mailbox"; readonly mailboxId: string }
  | { readonly kind: "starred" }
  | { readonly kind: "allMail" }
  | { readonly kind: "label"; readonly keyword: string }
  | { readonly kind: "search"; readonly text: string };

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
    case "search":
      return { kind: "search", text: view.text };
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
    default:
      return undefined;
  }
}

/**
 * Whether archiving means anything here: the conversation has to be in a
 * folder it can leave. The folders that are already an ending are out.
 */
export function canArchive(view: View, mailboxes: readonly Mailbox[]): boolean {
  const mailbox = mailboxOf(view, mailboxes);
  if (mailbox === undefined || byRole(mailboxes, "archive") === undefined) return false;
  return mailbox.role === null || mailbox.role === "inbox";
}

/** "All mail" and search leave out what was thrown away, as Gmail does. */
export function hiddenMailboxes(view: View, mailboxes: readonly Mailbox[]): ReadonlySet<string> {
  if (view.kind !== "allMail" && view.kind !== "search" && view.kind !== "label") return new Set();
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

