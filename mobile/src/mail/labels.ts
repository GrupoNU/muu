import { sameKeyword } from "@muu/core/mail/labels";
import type { MailboxLabelKey } from "@muu/core/mail/mailboxLabels";
import { mailboxLabel } from "@muu/core/mail/mailboxLabels";
import type { Mailbox } from "@muu/core/mail/types";

import type { Translator } from "../i18n/useStrings";
import type { AccountMail } from "../state/mailStore";
import type { View } from "../state/view";

export const formatMailbox = (mailbox: Mailbox, { t }: Pick<Translator, "t">): string => mailboxLabel(mailbox, (key: MailboxLabelKey) => t(key));

/** The name of what the list is showing, in the person's language. */
export function viewTitle(view: View, mail: AccountMail | undefined, { t }: Translator): string {
  switch (view.kind) {
    case "inbox":
      return t("mailbox.inbox");
    case "allInboxes":
      return t("phone.allInboxes");
    case "starred":
      return t("mailbox.flagged");
    case "allMail":
      return t("phone.allMail");
    case "search":
      return view.text;
    case "label":
      return mail?.labels.find((label) => sameKeyword(label.keyword, view.keyword))?.name ?? "";
    case "mailbox": {
      const mailbox = mail?.mailboxes.find((candidate) => candidate.id === view.mailboxId);
      if (mailbox === undefined) return "";
      if (mailbox.role === null && mailbox.name === mail?.snoozeMailboxName) {
        return t("snooze.mailboxName");
      }
      return formatMailbox(mailbox, { t });
    }
  }
}
