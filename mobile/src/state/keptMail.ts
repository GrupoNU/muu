import type { JmapClient } from "@muu/core/api/jmap";
import type { Mailbox } from "@muu/core/mail/types";

import { openCopy } from "../store/copy";
import type { Keeper } from "../store/keeper";
import { MailSync, type SyncOptions } from "../store/sync";
import type { Account } from "./accounts";
import { readingFrom, StoredPages, type Pages, type StoredPagesOptions } from "./storedPages";

export interface KeptMailOptions<S extends Pages> extends Pick<SyncOptions, "gate" | "isMetered" | "onChange" | "small">, Pick<StoredPagesOptions, "shown"> {
  readonly keeper: Pick<Keeper, "openMail" | "eraseMail">;
  readonly account: Pick<Account, "key" | "ref">;
  readonly client: JmapClient;
  /** Where the list reads from without a copy, and where its actions go. */
  readonly source: S;
  /** As the server said them last. Without any, the ones on the phone. */
  readonly mailboxes: () => readonly Mailbox[];
}

export interface KeptMail<S> {
  /** To be told when the app comes to the screen, and of what the server announces. */
  readonly sync: MailSync;
  readonly source: S;
}

/** The mail of one account, kept on the phone and equal to its server (docs/specs/L2-mobile-store.md §7, §12.1). */
export function keepMail<S extends Pages>({ keeper, account: { key, ref }, client, source, mailboxes, shown, ...options }: KeptMailOptions<S>): KeptMail<S> {
  const copy: SyncOptions["copy"] = () => openCopy(keeper, ref.signInId, ref.accountId);
  const sync = new MailSync({
    ...options,
    accountId: ref.accountId,
    copy,
    server: { call: (calls, signal) => client.call(calls, undefined, signal), session: (signal) => client.fetchSession(signal) },
  });
  const pages = new StoredPages({
    account: key,
    network: source,
    copy,
    covered: (walk) => sync.covered(walk),
    ready: () => sync.ready(),
    mailboxes: () => {
      const known = mailboxes();
      return known.length > 0 ? known : sync.folders;
    },
    ...(shown === undefined ? {} : { shown }),
  });
  return { sync, source: readingFrom(pages, source) };
}
