import { CAP_CORE, CAP_MAIL, backRef } from "@muu/core/api/jmap";
import { addressesFromMessage, mergeSighting, suggestAddresses, type IndexedAddress } from "@muu/core/mail/addressIndex";
import { asciiDomain } from "@muu/core/mail/addresses";
import type { Email } from "@muu/core/mail/types";

import type { AccountKey } from "../state/accounts";
import type { MailStore } from "../state/mailStore";
import { byRole } from "../state/view";

/** Of each folder, and how many at a time. */
const NEWEST = 200;

/**
 * Who somebody writes to, to suggest them as an address is typed: read from the
 * newest mail of the account, sent and received, the first time it is needed.
 *
 * One for each account, and never one for all: suggesting to one company the
 * people of another is how a message ends up with somebody it was not meant for.
 * It is in memory only. Epic M6 has a place on the phone for it.
 */
export class AddressBook {
  private readonly books = new Map<AccountKey, Map<string, IndexedAddress>>();
  private readonly loading = new Map<AccountKey, Promise<void>>();

  constructor(private readonly store: MailStore) {}

  suggest(key: AccountKey, typed: string, exclude: readonly string[]): readonly IndexedAddress[] {
    return suggestAddresses([...(this.books.get(key)?.values() ?? [])], typed, exclude);
  }

  /** All of them, for a search: there, nobody is written to. */
  people(key: AccountKey): readonly IndexedAddress[] {
    return [...(this.books.get(key)?.values() ?? [])];
  }

  load(key: AccountKey): Promise<void> {
    let loading = this.loading.get(key);
    if (loading === undefined) {
      loading = this.read(key).catch(() => {
        // Without it an address is typed whole. The next message asks again.
        this.loading.delete(key);
      });
      this.loading.set(key, loading);
    }
    return loading;
  }

  private async read(key: AccountKey): Promise<void> {
    const account = this.store.account(key);
    const reach = account === undefined ? undefined : this.store.reach(account.ref);
    if (account === undefined || reach === undefined) {
      this.loading.delete(key);
      return;
    }
    const { accountId } = account.ref;
    const book = new Map<string, IndexedAddress>();
    const own = new Set([...account.ownAddresses, ...reach.identities.map(({ email }) => email)].map((one) => one.toLowerCase()));
    for (const role of ["sent", "inbox"] as const) {
      const mailbox = byRole(reach.mailboxes, role);
      if (mailbox === undefined) continue;
      const response = await reach.client.call(
        [
          ["Email/query", { accountId, filter: { inMailbox: mailbox.id }, sort: [{ property: "receivedAt", isAscending: false }], limit: NEWEST }, "q"],
          ["Email/get", { accountId, ...backRef("ids", { resultOf: "q", name: "Email/query", path: "/ids" }), properties: ["from", "to", "cc", "receivedAt"] }, "g"],
        ],
        [CAP_CORE, CAP_MAIL],
      );
      const answer = response.methodResponses.find(([name, , id]) => name === "Email/get" && id === "g")?.[1];
      for (const email of (answer?.list ?? []) as readonly Email[]) {
        // Of what arrived, only who wrote: the others are whoever they chose.
        const seen = addressesFromMessage(role === "sent" ? { to: email.to, cc: email.cc } : { from: email.from });
        for (const { email: written, displayName } of seen) {
          const address = asciiDomain(written);
          if (own.has(address)) continue;
          const sighting = { email: address, displayName, seenAt: Date.parse(email.receivedAt ?? ""), source: role === "sent" ? "sent" : "browsed" } as const;
          let known = mergeSighting(book.get(address), sighting);
          // Somebody they write to comes before somebody who writes to them.
          if (role === "sent") known = { ...known, timesSeen: known.timesSeen + 2 };
          book.set(address, known);
        }
      }
    }
    this.books.set(key, book);
  }
}
