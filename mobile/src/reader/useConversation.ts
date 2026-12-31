import type { ApiErrorKind } from "@muu/core/api/errors";
import { apiErrorFromThrown } from "@muu/core/api/errors";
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

import { useMail, useMailStore, useOffline } from "../mail/MailProvider";
import type { AccountKey } from "../state/accounts";
import { sinceThen, snoozedFolder } from "../state/mailStore";

export interface Conversation {
  readonly status: "loading" | "ready" | "failed" | "gone";
  readonly error?: ApiErrorKind;
  /** Oldest first, with what was done to them here since they were read. Those with `bodyValues` can be shown whole. */
  readonly messages: readonly Email[];
  readonly expanded: ReadonlySet<string>;
  /** Why the open messages without `bodyValues` have none, when they were asked for and did not come. */
  readonly textError?: ApiErrorKind | undefined;
  readonly toggle: (id: string) => void;
  /** Asks again for what did not come. */
  readonly retry: () => void;
}

interface Loaded extends Pick<Conversation, "status" | "error" | "messages" | "textError"> {
  readonly messages: readonly Email[];
}

/**
 * One conversation, as the web app reads it: the rows of every message, and
 * the text of the open ones only (the rules are @muu/core's conversation.ts).
 */
export function useConversation(account: AccountKey, emailId: string): Conversation {
  const store = useMailStore();
  const [tries, setTries] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>({
    status: "loading",
    messages: [],
  });
  const [since, setSince] = useState(0);
  const [state, setState] = useState<ConversationState>(EMPTY_CONVERSATION);

  // Something did not go well, and it may have been done here: what there is now is asked for.
  const failures = useMail((state) => state.failedAction);

  const complete = useCallback(
    async (next: ConversationState, messages: readonly Email[]): Promise<Pick<Loaded, "messages" | "textError">> => {
      const reading = store.reading(account);
      const held = new Set(messages.filter((m) => m.bodyValues !== undefined).map((m) => m.id));
      const wanted = new Set(bodiesToFetch(next, messages, held));
      if (reading === undefined || wanted.size === 0) return { messages };
      const { texts, error = "unknown" } = await reading.read(messages.filter(({ id }) => wanted.has(id)));
      return {
        messages: messages.map((message) => texts.get(message.id) ?? message),
        textError: [...wanted].every((id) => texts.has(id)) ? undefined : error,
      };
    },
    [store, account],
  );

  useEffect(() => {
    let current = true;
    const load = async (): Promise<void> => {
      const asked = store.answeredActs();
      const found = await store.reading(account)?.conversation(emailId);
      if (found === undefined) {
        if (current) setLoaded({ status: "gone", messages: [] });
        return;
      }
      const rows = conversationOrder(found);
      const next: ConversationState = {
        ...EMPTY_CONVERSATION,
        expanded: initialExpanded(rows, emailId),
      };
      const { messages: read, textError } = await complete(next, rows);
      const messages = await store.withWaiting(account, read);
      if (!current) return;
      setSince(asked);
      setState(next);
      setLoaded({ status: "ready", messages, textError });
      // One whose text could not be shown was not read.
      const shown = new Set(messages.filter(({ bodyValues }) => bodyValues !== undefined).map(({ id }) => id));
      const unread = messagesToMarkRead(next, messages).filter((id) => shown.has(id));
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
  }, [store, account, emailId, complete, tries, failures]);

  const retry = useCallback(() => {
    setTries((before) => before + 1);
  }, []);
  // What is on the screen was cleaned in a way that its server does not trust any more.
  useEffect(() => store.reading(account)?.onRenewed(retry), [store, account, retry]);
  // What was missing for want of a connection comes by itself when there is one.
  const offline = useOffline();
  const isMissing = loaded.error === "network" || loaded.textError === "network";
  const [wasOffline, setWasOffline] = useState(offline);
  if (wasOffline !== offline) {
    setWasOffline(offline);
    if (!offline && isMissing) setTries(tries + 1);
  }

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
          setLoaded((before) => ({ ...before, textError: undefined, ...full }));
        },
        () => {
          // The row stays, without its text; tapping again asks again.
        },
      );
    },
    [state, messages, complete],
  );

  return { ...loaded, messages: now, expanded: state.expanded, toggle, retry };
}
