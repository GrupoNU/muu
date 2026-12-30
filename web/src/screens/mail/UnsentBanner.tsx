import { useEffect, useState } from "react";

import type { JmapClient } from "@muu/core/api/jmap";
import { fetchUnsent, type UnsentMessage } from "@muu/core/mail/unsent";
import { useTranslation } from "../../i18n/I18nProvider";
import styles from "./UnsentBanner.module.css";

/**
 * What did not leave, across the top of the mail screen like the vacation banner,
 * and for the same reason: nothing else in the app says it. The message is in
 * Sent, where it looks like one that did.
 *
 * One being tried again goes away by itself. The others stay until the person says
 * they saw it, which this browser remembers.
 */

const MOST_LINES = 3;
const MOST_PEOPLE = 3;
const MESSAGE = { failed: "unsent.failed", undecided: "unsent.undecided", retrying: "unsent.retrying" } as const;

export function UnsentBanner({
  client,
  accountId,
  refreshToken,
  undoWindowSeconds,
}: {
  readonly client: JmapClient;
  readonly accountId: string;
  /** Changes when the server says that something did. */
  readonly refreshToken: number;
  readonly undoWindowSeconds: number;
}): React.JSX.Element | null {
  const { t, format } = useTranslation();
  const [messages, setMessages] = useState<readonly UnsentMessage[]>([]);
  const [seen, setSeen] = useState<readonly string[]>(() => readSeen(accountId));

  useEffect(() => {
    const controller = new AbortController();
    void fetchUnsent(client, accountId, { now: Date.now(), undoWindowSeconds, signal: controller.signal }).then(
      (found) => {
        if (!controller.signal.aborted) setMessages(found);
      },
      // What was known a moment ago is still the best there is to say.
      () => undefined,
    );
    return () => {
      controller.abort();
    };
  }, [client, accountId, refreshToken, undoWindowSeconds]);

  const shown = messages.filter(({ id, kind }) => kind === "retrying" || !seen.includes(id));
  if (shown.length === 0) return null;
  const more = shown.length - MOST_LINES;

  return (
    <div className={styles.banner} role="status">
      <ul className={styles.list}>
        {shown.slice(0, MOST_LINES).map(({ id, kind, subject, recipients }) => (
          <li key={id}>
            {format(
              MESSAGE[kind],
              subject === "" ? t("notification.noSubject") : subject,
              people(recipients),
            )}
          </li>
        ))}
        {more > 0 && <li>{format("unsent.more", more)}</li>}
      </ul>
      {shown.some(({ kind }) => kind !== "retrying") && (
        <button
          type="button"
          className={styles.dismiss}
          onClick={() => {
            // Those on the screen: one behind "and 2 more" was not read.
            const read = shown.slice(0, MOST_LINES).filter(({ kind }) => kind !== "retrying").map(({ id }) => id);
            // And of the earlier ones only what the server still tells.
            const next = [...seen.filter((id) => messages.some((message) => message.id === id)), ...read];
            setSeen(next);
            writeSeen(accountId, next);
          }}
        >
          {t("unsent.dismiss")}
        </button>
      )}
    </div>
  );
}

function people(addresses: readonly string[]): string {
  const more = addresses.length - MOST_PEOPLE;
  return addresses.slice(0, MOST_PEOPLE).join(", ") + (more > 0 ? ` +${String(more)}` : "");
}

const keyOf = (accountId: string): string => `muu.unsentSeen.${accountId}`;

/** Storage can throw, and hold anything: then nothing was seen. */
function readSeen(accountId: string): readonly string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(keyOf(accountId)) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeSeen(accountId: string, ids: readonly string[]): void {
  try {
    localStorage.setItem(keyOf(accountId), JSON.stringify(ids));
  } catch {
    // It comes back on the next visit.
  }
}
