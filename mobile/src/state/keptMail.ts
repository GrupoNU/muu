import type { JmapClient } from "@muu/core/api/jmap";
import type { Mailbox } from "@muu/core/mail/types";

import { openCopy } from "../store/copy";
import { KeptFiles, type SealedFiles } from "../store/files";
import type { Keeper } from "../store/keeper";
import { MailSync, type SyncOptions } from "../store/sync";
import type { Account } from "./accounts";
import { KeptReading, type Reading } from "./reading";
import { readingFrom, StoredPages, type Pages, type StoredPagesOptions } from "./storedPages";

export interface KeptMailOptions<S extends Pages> extends Pick<SyncOptions, "gate" | "isMetered" | "onChange" | "small" | "now">, Pick<StoredPagesOptions, "shown"> {
  readonly keeper: Pick<Keeper, "openMail" | "eraseMail">;
  readonly account: Pick<Account, "key" | "ref">;
  readonly client: JmapClient;
  /** Where the files of messages are kept. Without it, neither they nor any text that nobody opened. */
  readonly sealed?: { readonly files: SealedFiles; readonly random: () => string } | undefined;
  /** Where the list reads from without a copy, and where its actions go. */
  readonly source: S;
  /** As the server said them last. Without any, the ones on the phone. */
  readonly mailboxes: () => readonly Mailbox[];
}

export interface KeptMail<S> {
  /** To be told when the app comes to the screen, and of what the server announces. */
  readonly sync: MailSync;
  readonly source: S;
  /** What the reader shows, for {@link MailStore.keep}. */
  readonly reading: Reading;
}

/** The mail of one account, kept on the phone and equal to its server (docs/specs/L2-mobile-store.md §7, §12.1). */
export function keepMail<S extends Pages>({ keeper, account: { key, ref }, client, source, mailboxes, shown, sealed, ...options }: KeptMailOptions<S>): KeptMail<S> {
  const copy: SyncOptions["copy"] = () => openCopy(keeper, ref.signInId, ref.accountId);
  const files =
    sealed === undefined
      ? undefined
      : new KeptFiles({
          sealed: sealed.files,
          random: sealed.random,
          now: options.now ?? Date.now,
          isShut: () => sync.isShut,
          open: async () => ({ rows: await copy(), account: (await keeper.openMail(ref.signInId, ref.accountId)).account }),
        });
  const sync: MailSync = new MailSync({
    ...options,
    ...(sealed === undefined || files === undefined ? {} : { conditions: () => sealed.files.conditions(), tidyFiles: () => files.tidy().catch(() => undefined) }),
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
  return { sync, source: readingFrom(pages, source), reading: new KeptReading({ ref, sync, copy, client, files }) };
}
