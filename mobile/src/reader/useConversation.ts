import type { ApiErrorKind } from "@muu/core/api/errors";
import { apiErrorFromThrown } from "@muu/core/api/errors";
import {
  fetchConversationMessages,
  fetchMessageDetail,
  fetchThreadRows,
} from "@muu/core/mail/api";
import {
  bodiesToFetch,
  conversationOrder,
  EMPTY_CONVERSATION,
  initialExpanded,
  messagesToMarkRead,
  toggleExpanded,
  type ConversationState,
} from "@muu/core/mail/conversation";
import type { Email } from "@muu/core/mail/types";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useMail, useMailStore } from "../mail/MailProvider";
import type { AccountKey } from "../state/accounts";
import { sinceThen, snoozedFolder } from "../state/mailStore";

export interface Conversation {
  readonly status: "loading" | "ready" | "failed" | "gone";
  readonly error?: ApiErrorKind;
  /** Oldest first, with what was done to them here since they were read. Those with `bodyValues` can be shown whole. */
  readonly messages: readonly Email[];
  readonly expanded: ReadonlySet<string>;
  readonly toggle: (id: string) => void;
}

/**
 * One conversation, as the web app reads it: the rows of every message, and
 * the text of the open ones only (the rules are @muu/core's conversation.ts).
 */
export function useConversation(account: AccountKey, emailId: string): Conversation {
  const store = useMailStore();
  const [loaded, setLoaded] = useState<Pick<Conversation, "status" | "error" | "messages">>({
    status: "loading",
    messages: [],
  });
  const [since, setSince] = useState(0);
  const [state, setState] = useState<ConversationState>(EMPTY_CONVERSATION);

  // Something did not go well, and it may have been done here: what there is now is asked for.
  const failures = useMail((state) => state.failedAction);

  const complete = useCallback(
    async (next: ConversationState, messages: readonly Email[]): Promise<readonly Email[]> => {
      const client = store.client(account);
      const accountId = store.account(account)?.ref.accountId;
      if (client === undefined || accountId === undefined) return messages;
      const held = new Set(messages.filter((m) => m.bodyValues !== undefined).map((m) => m.id));
      const wanted = bodiesToFetch(next, messages, held);
      const bodies = await fetchConversationMessages(client, accountId, wanted);
      const byId = new Map(bodies.map((email) => [email.id, email]));
      return messages.map((message) => byId.get(message.id) ?? message);
    },
    [store, account],
  );

  useEffect(() => {
    let current = true;
    const load = async (): Promise<void> => {
      const asked = store.answeredActs();
      const client = store.client(account);
      const accountId = store.account(account)?.ref.accountId;
      if (client === undefined || accountId === undefined) {
        setLoaded({ status: "gone", messages: [] });
        return;
      }
      const { email, thread } = await fetchMessageDetail(client, accountId, emailId);
      if (email === undefined) {
        if (current) setLoaded({ status: "gone", messages: [] });
        return;
      }
      const others = (thread?.emailIds ?? []).filter((id) => id !== emailId);
      const rows = conversationOrder([email, ...(await fetchThreadRows(client, accountId, others))]);
      const next: ConversationState = {
        ...EMPTY_CONVERSATION,
        expanded: initialExpanded(rows, emailId),
      };
      const messages = await store.withWaiting(account, await complete(next, rows));
      if (!current) return;
      setSince(asked);
      setState(next);
      setLoaded({ status: "ready", messages });
      const unread = messagesToMarkRead(next, messages);
      void store.markRead(account, messages.filter(({ id }) => unread.includes(id)));
    };
    load().catch((error: unknown) => {
      if (!current) return;
      // What is on the screen stays on it.
      setLoaded((before) =>
        before.status === "ready" ? before : { status: "failed", error: apiErrorFromThrown(error).kind, messages: [] },
      );
    });
    return () => {
      current = false;
    };
  }, [store, account, emailId, complete, failures]);

  const { messages } = loaded;
  const acts = useMail((state) => state.acts);
  const snoozed = useMail((state) => (state.mail[account] === undefined ? undefined : snoozedFolder(state.mail[account])?.id));
  const now = useMemo(() => sinceThen(messages, acts, since, account, snoozed), [messages, acts, since, account, snoozed]);
  const toggle = useCallback(
    (id: string) => {
      const next = toggleExpanded(state, id);
      setState(next);
      complete(next, messages).then(
        (full) => {
          setLoaded((before) => ({ ...before, messages: full }));
        },
        () => {
          // The row stays, without its text; tapping again asks again.
        },
      );
    },
    [state, messages, complete],
  );

  return { ...loaded, messages: now, expanded: state.expanded, toggle };
}
