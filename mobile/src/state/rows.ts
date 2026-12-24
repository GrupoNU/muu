import { formatListDate } from "@muu/core/mail/format";
import { labelsFor, type Label } from "@muu/core/mail/labelStore";
import { previewText } from "@muu/core/mail/previewText";
import {
  displaySubject,
  isFromSelf,
  recipientRowLabel,
  senderLabel,
} from "@muu/core/mail/threading";
import { isFlagged, isSeen, type Email, type MailboxRole } from "@muu/core/mail/types";

import type { Account, AccountKey } from "./accounts";

/** One conversation, as the list shows it. */
export interface Row {
  /** Unique across accounts: two servers may well use the same thread id. */
  readonly key: string;
  readonly account: AccountKey;
  readonly threadId: string;
  /** The message that stands for the conversation: the newest in this view. */
  readonly latest: Email;
  /** Every message of the conversation, oldest first. At least one. */
  readonly messages: readonly Email[];
}

export function rowKey(account: AccountKey, threadId: string): string {
  return `${account}/${threadId}`;
}

export function makeRow(account: AccountKey, latest: Email, members: readonly Email[]): Row {
  const threadId = latest.threadId ?? latest.id;
  const messages = members.some((email) => email.id === latest.id) ? members : [...members, latest];
  return {
    key: rowKey(account, threadId),
    account,
    threadId,
    latest,
    messages: [...messages].sort(
      (a, b) => compare(a.receivedAt ?? "", b.receivedAt ?? "") || compare(a.id, b.id),
    ),
  };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Newest first; ties broken by key so that the order never flickers. */
export function compareRows(a: Row, b: Row): number {
  return (
    compare(b.latest.receivedAt ?? "", a.latest.receivedAt ?? "") || compare(a.key, b.key)
  );
}

export const isRowUnread = (row: Row): boolean => row.messages.some((email) => !isSeen(email));
export const isRowStarred = (row: Row): boolean => row.messages.some(isFlagged);

/** What a row says, apart from its colours. */
export interface RowText {
  readonly sender: string;
  /** Who the circle stands for. */
  readonly avatar: string;
  /** Messages in the conversation; undefined for a single one. */
  readonly count: number | undefined;
  readonly subject: string;
  readonly preview: string;
  readonly date: string;
}

export interface RowWords {
  readonly me: string;
  readonly meAlone: string;
  readonly toPrefix: string;
  readonly noRecipients: string;
  readonly noSubject: string;
  readonly unknownSender: string;
  readonly yesterday: string;
}

export function rowText(
  row: Row,
  account: Pick<Account, "ownAddresses">,
  words: RowWords,
  options: {
    readonly locale: string;
    readonly now: Date;
    readonly role?: MailboxRole | null | undefined;
  },
): RowText {
  const outgoing = options.role === "sent" || options.role === "drafts";
  const sender = outgoing
    ? (recipientRowLabel(row, words.toPrefix) ?? words.noRecipients)
    : participants(row.messages, account.ownAddresses, words);
  const avatar = outgoing ? firstRecipient(row.latest) : otherPerson(row, account.ownAddresses);
  return {
    sender,
    avatar: avatar ?? sender,
    count: row.messages.length > 1 ? row.messages.length : undefined,
    subject: displaySubject(row.latest.subject) || words.noSubject,
    preview: previewText(row.latest.preview ?? "", { maxChars: 140 }),
    date: rowDate(row.latest.receivedAt, options.locale, options.now, words.yesterday),
  };
}

/**
 * Who took part. One person: the full name. Several: given names, oldest
 * first, at most the one who started and the last two.
 */
function participants(
  messages: readonly Email[],
  own: readonly string[],
  words: RowWords,
): string {
  const people = new Map<string, string>();
  let alone = words.meAlone;
  for (const email of messages) {
    const address = email.from?.[0]?.email.toLowerCase() ?? "";
    if (isFromSelf(email, own)) {
      people.set("me", words.me);
    } else {
      if (!people.has(address)) people.set(address, senderLabel(email) ?? words.unknownSender);
      alone = people.get(address) ?? alone;
    }
  }
  const names = [...people.values()];
  if (names.length === 1) return alone;
  const chosen = names.length <= 3 ? names : [names[0] ?? "", ...names.slice(-2)];
  return chosen.map(givenName).join(", ");
}

/** The first word of a personal name. An address stays whole. */
function givenName(name: string): string {
  return name.includes("@") ? name : (name.split(/\s+/)[0] ?? name);
}

/** The newest message by somebody else decides the circle. */
function otherPerson(row: Row, own: readonly string[]): string | undefined {
  const others = row.messages.filter((email) => !isFromSelf(email, own));
  return senderLabel(others[others.length - 1] ?? row.latest);
}

function firstRecipient(email: Email): string | undefined {
  const first = email.to?.[0];
  return first === undefined ? undefined : first.name?.trim() || first.email;
}

/**
 * The row's date. The shared rule, plus the two things the approved phone
 * screens do differently: "yesterday" in words, and no leading zero in hours.
 */
export function rowDate(
  iso: string | undefined,
  locale: string,
  now: Date,
  yesterdayWord: string,
): string {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return "";
  if (isSameDay(date, now)) {
    const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
    // Android's own formatter pads the hour whatever it is asked.
    return time.replace(/^0(?=\d)/, "");
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return isSameDay(date, yesterday) ? yesterdayWord : formatListDate(iso, locale, now);
}

const isSameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** The labels any message of the conversation carries. */
export function rowLabels(row: Row, known: readonly Label[]): readonly Label[] {
  const keywords: Record<string, boolean> = {};
  for (const email of row.messages) Object.assign(keywords, email.keywords);
  return labelsFor(keywords, known);
}
