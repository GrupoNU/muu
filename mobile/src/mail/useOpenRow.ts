import type { Email, Mailbox } from "@muu/core/mail/types";
import { useRouter } from "expo-router";
import { useCallback } from "react";

import type { Row } from "../state/rows";
import { useMailStore } from "./MailProvider";

/** Opens a conversation, or a draft where it is written. `isInstead`: in the place of this screen. Always the same function. */
export function useOpenRow(): (row: Row, isInstead?: boolean) => void {
  const router = useRouter();
  const store = useMailStore();
  return useCallback(
    ({ latest, account }: Row, isInstead = false) => {
      const go = isInstead ? router.replace : router.push;
      if (latest.keywords?.$draft === true && isInDrafts(latest, store.mailboxes(account))) {
        go({ pathname: "/compose", params: { account, email: latest.id, intent: "draft" } });
      } else go({ pathname: "/conversation", params: { account, email: latest.id } });
    },
    [router, store],
  );
}

const isInDrafts = (email: Email, mailboxes: readonly Mailbox[]): boolean =>
  mailboxes.some(({ id, role }) => role === "drafts" && email.mailboxIds?.[id] === true);
