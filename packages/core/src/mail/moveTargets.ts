/** Which folders a conversation can be moved to. */

import { buildMailboxTree, type MailboxNode } from "./mailboxes";
import type { FolderVisibility } from "./prefs";
import { effectiveVisibility } from "./railCuration";
import type { Mailbox } from "./types";

export interface MoveTargetOptions {
  /** The one it is in: moving there is nothing. */
  readonly shown?: string | undefined;
  /** What is put in Snoozed by hand never wakes. */
  readonly snoozedName?: string | undefined;
  readonly visibility?: Readonly<Record<string, FolderVisibility>>;
}

/**
 * In the order of the menu of folders. Not Sent nor Drafts, that say what a message
 * is and not where somebody put it; nor what the person, or the policy, hides.
 */
export function moveTargets(mailboxes: readonly Mailbox[], { shown, snoozedName, visibility = {} }: MoveTargetOptions): readonly MailboxNode[] {
  return buildMailboxTree(mailboxes).filter(
    ({ mailbox }) =>
      mailbox.id !== shown &&
      mailbox.role !== "sent" &&
      mailbox.role !== "drafts" &&
      !(mailbox.role === null && mailbox.name === snoozedName) &&
      mailbox.myRights.mayAddItems &&
      effectiveVisibility(mailbox, mailboxes, visibility) !== "hide",
  );
}
