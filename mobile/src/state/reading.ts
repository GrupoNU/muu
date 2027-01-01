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
  /**
   * One message with everything that an answer to it, or passing it on, is made of: all of its text,
   * who it came from and where it wants to be answered, and which files it has. Undefined: it is not
   * there any more. Rejects with {@link NotWholeError} when nobody can give all of it now.
   */
  original(emailId: string): Promise<Email | undefined>;
  /** As the phone knows them, for before the server says them. */
  readonly folders: readonly Mailbox[];
  /** Told when what was read should be read again. */
  onRenewed(listener: () => void): () => void;
  /** The files kept on the phone. */
  readonly files: KeptFiles | undefined;
}

/** Nobody answered, or not well. Anything else is an answer: a session that ended shows no mail. */
const NO_ANSWER: readonly ApiErrorKind[] = ["network", "server-error", "rate-limited"];

/** Its server does not answer, and the phone does not have all of a message. What there is is not given as if it were all. */
export class NotWholeError extends Error {}

/** Of a message that somebody answers. What is shown of one is less, and here none may be missing. */
export const MOST_QUOTED = 4 * 1024 * 1024;

/** A server says each of these, also when there is none. One that is not here is one that nobody knows. */
const NEEDED = ["from", "to", "cc", "replyTo", "messageId", "references", "sentAt", "textBody", "htmlBody", "attachments", "bodyValues"] as const satisfies readonly (keyof Email)[];

function isWhole(email: Email): boolean {
  if (NEEDED.some((property) => email[property] === undefined)) return false;
  return [...(email.textBody ?? []), ...(email.htmlBody ?? [])].every(({ type, partId }) => {
    if (!type.startsWith("text/")) return true;
    const value = email.bodyValues?.[partId ?? ""];
    return value !== undefined && !value.isTruncated;
  });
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

  async original(emailId: string): Promise<Email | undefined> {
    try {
      return (await fetchMessageDetail(this.client, this.ref.accountId, emailId, { maxBodyValueBytes: MOST_QUOTED })).email;
    } catch (thrown) {
      throw NO_ANSWER.includes(apiErrorFromThrown(thrown).kind) ? new NotWholeError() : thrown;
    }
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
  readonly sync: Pick<MailSync, "folders" | "isShut" | "isSound" | "onRenewed" | "read" | "kept">;
  readonly copy: () => Promise<MailRows>;
  readonly client: JmapClient;
  readonly files: KeptFiles | undefined;
}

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

  /** A message never changes: what the phone has of it, when it has it all, is what its server would say. */
  async original(emailId: string): Promise<Email | undefined> {
    const { copy, sync } = this.options;
    const own = async (): Promise<Email | undefined> => {
      const row = (await (await copy()).conversationOf(emailId)).find(({ id }) => id === emailId);
      const email = row === undefined ? undefined : (await sync.kept([row])).get(emailId);
      return email !== undefined && isWhole(email) ? email : undefined;
    };
    const here = await own().catch(() => undefined);
    if (here !== undefined && sync.isSound) return here;
    try {
      return await this.network.original(emailId);
    } catch (thrown) {
      if (here !== undefined && !sync.isShut && thrown instanceof NotWholeError) return here;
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
