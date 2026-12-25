/**
 * Who an answer goes to, for a person with several addresses.
 *
 * `replyRecipients` (quoting.ts) knows one address of one's own. With aliases,
 * or when the message being answered is one's own, that is not enough to never
 * write to oneself and never leave the other person out:
 *
 *   - Answering one's own message goes on writing to whoever it went to, as in
 *     Gmail, and not to oneself.
 *   - `Reply-To` is where the sender asks to be answered (RFC 5322 §3.6.2). An
 *     empty one, or one that only names the reader, is not an answer to that.
 *   - Nobody gets it twice, and an address without a mailbox is not invented.
 */

import { asciiDomain, dedupeAddresses, wireToChips, type AddressChip } from "./addresses";
import type { Email, EmailAddress } from "./types";

export interface ReplyTargets {
  readonly to: readonly AddressChip[];
  readonly cc: readonly AddressChip[];
  /**
   * The addresses of `to` that are not among those the message says it came
   * from: instead of the sender, or next to them. It is common (lists,
   * ticketing) and also how an answer is led astray: whoever shows this names
   * every one of them.
   */
  readonly strangers: readonly string[];
}

/** To compare: both as they are written in a message. */
const lower = (address: string): string => asciiDomain(address.trim()).toLowerCase();

export function replyTargets(
  email: Pick<Email, "from" | "replyTo" | "to" | "cc">,
  own: readonly string[],
  all: boolean,
): ReplyTargets {
  const mine = new Set(own.map(lower));
  const without = (list: readonly EmailAddress[] | null | undefined, others: readonly string[] = []): readonly AddressChip[] =>
    dedupeAddresses(wireToChips(list), [...mine, ...others]);
  const senders = email.from ?? [];
  const fromMe = senders.length > 0 && senders.every((sender) => mine.has(lower(sender.email)));

  if (fromMe) {
    const to = without(email.to);
    const cc = without(email.cc, to.map((chip) => chip.email));
    if (to.length > 0) return { to, cc: all ? cc : [], strangers: [] };
    // Sent to oneself, or only with copies: the copies are who there is.
    if (cc.length > 0) return { to: all ? cc : cc.slice(0, 1), cc: [], strangers: [] };
    return { to: dedupeAddresses(wireToChips(senders), []), cc: [], strangers: [] };
  }

  const asked = without(email.replyTo);
  const to = asked.length > 0 ? asked : without(senders);
  const known = new Set(wireToChips(senders).map((chip) => lower(chip.email)));
  const strangers = to.map((chip) => chip.email).filter((address) => !known.has(lower(address)));
  if (!all) return { to, cc: [], strangers };
  const cc = without([...(email.to ?? []), ...(email.cc ?? [])], to.map((chip) => chip.email));
  return { to, cc, strangers };
}

/** Which of one's own addresses the message was written to, to answer from that one. */
export function addressedAs(email: Pick<Email, "from" | "to" | "cc">, own: readonly string[]): string | undefined {
  const mine = new Map(own.map((address) => [lower(address), address]));
  for (const list of [email.from, email.to, email.cc]) {
    for (const { email: address } of list ?? []) {
      const found = mine.get(lower(address));
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
