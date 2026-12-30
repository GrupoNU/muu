import { apiErrorFromThrown, type ApiErrorKind } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import { fetchConversationMessages, fetchMessageDetail, fetchThreadRows } from "@muu/core/mail/api";
import type { Email, Mailbox } from "@muu/core/mail/types";

import type { KeptFiles } from "../store/files";
import type { MailRows } from "../store/mail";
import type { MailSync, Texts } from "../store/sync";
import type { AccountRef } from "./accounts";

/**
 * Where the reader has the messages of one account from. **Nothing of what it gives was cleaned
 * here**: from the phone or from the network, it goes through reader/useMailDocument.ts.
 */
export interface Reading {
  readonly ref: AccountRef;
  /** The whole conversation of a message. Undefined: it is not there any more. Rejects when nobody knows. */
  conversation(emailId: string): Promise<readonly Email[] | undefined>;
  /** Their text. Never rejects: some may be here and others not. */
  read(messages: readonly Email[]): Promise<Texts>;
  /** As the phone knows them, for before the server says them. */
  readonly folders: readonly Mailbox[];
  /** Told when what was read should be read again. */
  onRenewed(listener: () => void): () => void;
  /** The files kept on the phone. */
  readonly files: KeptFiles | undefined;
}

/** The server, and nothing on the phone. */
export class NetworkReading implements Reading {
  readonly files = undefined;
  readonly folders = [];
  readonly onRenewed = () => () => undefined;

  constructor(
    readonly ref: AccountRef,
    private readonly client: JmapClient,
  ) {}

  async conversation(emailId: string): Promise<readonly Email[] | undefined> {
    const { client, ref } = this;
    const { email, thread } = await fetchMessageDetail(client, ref.accountId, emailId);
    if (email === undefined) return undefined;
    const others = (thread?.emailIds ?? []).filter((id) => id !== emailId);
    return [email, ...(await fetchThreadRows(client, ref.accountId, others))];
  }

  async read(messages: readonly Email[]): Promise<Texts> {
    try {
      const found = await fetchConversationMessages(this.client, this.ref.accountId, messages.map(({ id }) => id));
      return { texts: new Map(found.map((email) => [email.id, email])) };
    } catch (thrown) {
      return { texts: new Map(), error: apiErrorFromThrown(thrown).kind };
    }
  }
}

export interface KeptReadingOptions {
  readonly ref: AccountRef;
  readonly sync: Pick<MailSync, "folders" | "isShut" | "isSound" | "onRenewed" | "read">;
  readonly copy: () => Promise<MailRows>;
  readonly client: JmapClient;
  readonly files: KeptFiles | undefined;
}

/** Nobody answered, or not well. Anything else is an answer: a session that ended shows no mail. */
const NO_ANSWER: readonly ApiErrorKind[] = ["network", "server-error", "rate-limited"];

/** The phone, and its server for what is not on it (docs/specs/L2-mobile-store.md §9). */
export class KeptReading implements Reading {
  readonly ref: AccountRef;
  readonly files: KeptFiles | undefined;
  private readonly network: NetworkReading;

  constructor(private readonly options: KeptReadingOptions) {
    this.ref = options.ref;
    this.files = options.files;
    this.network = new NetworkReading(options.ref, options.client);
  }

  get folders(): readonly Mailbox[] {
    return this.options.sync.folders;
  }

  async conversation(emailId: string): Promise<readonly Email[] | undefined> {
    const { copy, sync } = this.options;
    const here = await copy().then(
      (rows) => rows.conversationOf(emailId),
      () => [],
    ).catch((): readonly Email[] => []);
    if (here.length > 0 && sync.isSound) return here;
    try {
      return await this.network.conversation(emailId);
    } catch (thrown) {
      if (here.length > 0 && !sync.isShut && NO_ANSWER.includes(apiErrorFromThrown(thrown).kind)) return here;
      throw thrown;
    }
  }

  onRenewed(listener: () => void): () => void {
    return this.options.sync.onRenewed(listener);
  }

  read(messages: readonly Email[]): Promise<Texts> {
    return this.options.sync.read(messages);
  }
}
