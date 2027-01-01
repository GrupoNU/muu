import { CAP_TRIAGE } from "@muu/core/mail/triage";
import type { JmapSession } from "@muu/core/api/jmap";
import type { Email } from "@muu/core/mail/types";

import { bodyOf, MailServer, placesOf, type Message } from "./mailServer";

export const SNOOZED = "Snoozed";
interface Refusal {
  readonly type: string;
}

/**
 * The same server, that lets a client change its mail, with muud's rules (internal/sync/write.go):
 * one folder for each message, a move that was done already is done, one to a folder that is not
 * there is "not found", and what is destroyed out of Trash goes to Trash.
 *
 * With `identities` it also takes messages and sends them, each one at once.
 */
export class ActingServer extends MailServer {
  readonly snoozes = new Map<string, string>();
  readonly muted = new Set<string>();
  /** What was sent, oldest first. */
  readonly sent: { readonly id: string; readonly emailId: string; readonly sendAt: string; readonly message: Partial<Email> }[] = [];
  /** What a client did, one line for each message. */
  readonly did: { readonly blob: string; readonly what: string }[] = [];
  /** Where a client was told that each message is, the last time that it asked. */
  private readonly told = new Map<string, string>();
  /** Asked to snooze until an hour that was over. */
  readonly late: string[] = [];
  /** Says no to a change of a message. */
  refuses: (message: Message) => Refusal | undefined = () => undefined;

  override async session(): Promise<JmapSession> {
    const session = await super.session();
    return { ...session, capabilities: { ...session.capabilities, [CAP_TRIAGE]: { snoozeMailboxName: SNOOZED } } };
  }

  /** What is snoozed and what is muted go with their messages, whatever their ids. */
  override refill(): void {
    const before = [...this.live()];
    super.refill();
    const now = new Map(this.live().map((message) => [message.blob, message]));
    const [snoozes, muted] = [new Map(this.snoozes), new Set(this.muted)];
    this.snoozes.clear();
    this.muted.clear();
    for (const { id, blob, thread } of before) {
      const same = now.get(blob);
      const until = snoozes.get(id);
      if (same !== undefined && until !== undefined) this.snoozes.set(same.id, until);
      if (same !== undefined && muted.has(thread)) this.muted.add(same.thread);
    }
  }

  /** The name of a folder, for who has no ids: another epoch gives others. */
  nameOf(id: string): string {
    return this.data.folders.find((folder) => folder.id === id)?.name ?? "?";
  }

  protected override answer(name: string, args: never): readonly [string, Record<string, unknown>] {
    const { accountId } = this;
    const { update = {}, destroy = [], create = {} } = args as { readonly update?: Record<string, Record<string, true | null>>; readonly destroy?: string[]; readonly create?: Record<string, Record<string, string>> };
    switch (name) {
      case "Email/get": {
        const answer = super.answer(name, args);
        for (const { id, mailboxIds } of (answer[1].list ?? []) as { readonly id: string; readonly mailboxIds?: Record<string, boolean> }[]) if (mailboxIds !== undefined) this.told.set(id, Object.keys(mailboxIds)[0] ?? "");
        return answer;
      }
      case "Email/set": {
        const updated: Record<string, null> = {};
        const notUpdated: Record<string, Refusal> = {};
        const notDestroyed: Record<string, Refusal> = {};
        const destroyed: string[] = [];
        if (this.identities !== undefined && Object.keys(create).length > 0) return [name, this.take(create)];
        for (const [id, patch] of Object.entries(update)) {
          const refusal = this.patch(id, patch);
          if (refusal === undefined) updated[id] = null;
          else notUpdated[id] = refusal;
        }
        for (const id of destroy) {
          const message = this.find(id);
          const trash = this.data.folders.find(({ role }) => role === "trash")?.id ?? "";
          if (message === undefined) notDestroyed[id] = { type: "notFound" };
          else {
            this.did.push({ blob: message.blob, what: message.folder === trash ? "erase" : "to Trash by erasing" });
            this.change((touch) => {
              if (message.folder === trash) message.isDead = true;
              else message.folder = trash;
              touch(message);
            });
            destroyed.push(id);
          }
        }
        return [name, { accountId, oldState: "x", newState: "x", updated, notUpdated, destroyed, notDestroyed }];
      }
      case "Email/query": {
        const { filter, collapseThreads = false, position = 0, limit = 0 } = args as { readonly filter: { readonly inMailbox?: string; readonly text?: string }; readonly collapseThreads?: boolean; readonly position?: number; readonly limit?: number };
        if (!collapseThreads) return super.answer(name, args);
        // The newest of each conversation, as the list asks for them.
        const seen = new Set<string>();
        const all = this.live()
          .filter((message) => {
            const { inMailbox, text } = filter;
            return (inMailbox === undefined || placesOf(message).includes(inMailbox)) && (text === undefined || this.answers(message, text));
          })
          .sort((a, b) => b.second - a.second || b.n - a.n)
          .filter(({ thread }) => !seen.has(thread) && seen.add(thread));
        return [name, { accountId, queryState: "x", position, ids: all.slice(position, position + limit).map(({ id }) => id) }];
      }
      case "Snooze/get":
        return [name, { accountId, state: "x", list: [...this.snoozes].map(([id, until]) => ({ id, until, originMailboxName: null })), notFound: [] }];
      case "Snooze/set": {
        const created: Record<string, unknown> = {};
        const notCreated: Record<string, Refusal> = {};
        for (const [key, { emailId = "", until = "" }] of Object.entries(create)) {
          const message = this.find(emailId);
          if (message === undefined) {
            notCreated[key] = { type: "notFound" };
            continue;
          }
          if (Date.parse(until) <= this.now()) this.late.push(message.blob);
          const folder = this.data.folders.find(({ name }) => name === SNOOZED)?.id ?? this.folder(SNOOZED);
          this.did.push({ blob: message.blob, what: `snooze ${this.nameOf(this.told.get(emailId) ?? message.folder)}` });
          this.snoozes.set(emailId, until);
          this.change((touch) => {
            message.folder = folder;
            touch(message);
          });
          created[key] = { id: emailId };
        }
        return [name, { accountId, oldState: "x", newState: "x", created, notCreated }];
      }
      case "EmailSubmission/query":
        return [name, { accountId, queryState: "x", position: 0, ids: [] }];
      case "EmailSubmission/get":
        return [name, { accountId, state: String(this.sent.length), list: this.sent.map(({ id, emailId, sendAt }) => ({ id, emailId, sendAt, undoStatus: "final", deliveryStatus: {} })), notFound: [] }];
      case "EmailSubmission/set":
        return [name, this.send(args)];
      case "Mute/get":
        return [name, { accountId, state: "x", list: [...this.muted].map((id) => ({ id })), notFound: [] }];
      case "Mute/set":
        for (const { threadId = "" } of Object.values(create)) this.muted.add(threadId);
        for (const id of destroy) this.muted.delete(id);
        return [name, { accountId, oldState: "x", newState: "x", created: Object.fromEntries(Object.entries(create).map(([key, { threadId }]) => [key, { id: threadId }])), destroyed: destroy }];
      default:
        return super.answer(name, args);
    }
  }

  /** A file is taken only if some message has it, as muud does. */
  private take(create: Record<string, Partial<Email>>): Record<string, unknown> {
    const files = new Set(this.live().flatMap((message) => (this.texts.get(message.blob)?.attachments ?? bodyOf(message, this.policy).attachments ?? []).map(({ blobId }) => blobId)));
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, unknown> = {};
    for (const [key, { mailboxIds = {}, keywords = {}, ...email }] of Object.entries(create)) {
      const lost = (email.attachments ?? []).find(({ blobId }) => !files.has(blobId));
      if (lost !== undefined) {
        notCreated[key] = { type: "blobNotFound", notFound: [lost.blobId] };
        continue;
      }
      const message = this.add(Object.keys(mailboxIds)[0] ?? "", Math.floor(this.now() / 1000), { keywords: keywords as Record<string, true> });
      this.texts.set(message.blob, email);
      created[key] = { id: message.id, blobId: message.blob, threadId: message.thread, size: 1 };
    }
    return { accountId: this.accountId, oldState: "x", newState: "x", created, notCreated };
  }

  private send({ create = {}, onSuccessUpdateEmail = {} }: { readonly create?: Record<string, { readonly emailId: string }>; readonly onSuccessUpdateEmail?: Record<string, Record<string, true | null>> }): Record<string, unknown> {
    const created: Record<string, unknown> = {};
    for (const [key, { emailId }] of Object.entries(create)) {
      const one = { id: `sub${this.sent.length + 1}`, emailId, sendAt: new Date(this.now()).toISOString(), message: this.texts.get(this.find(emailId)?.blob ?? "") ?? {} };
      this.sent.push(one);
      created[key] = { id: one.id, undoStatus: "final", sendAt: one.sendAt };
      this.patch(emailId, onSuccessUpdateEmail[`#${key}`] ?? {});
    }
    return { accountId: this.accountId, oldState: "x", newState: "x", created };
  }

  private find(id: string): Message | undefined {
    const message = this.data.messages.get(id);
    return message?.isDead === false ? message : undefined;
  }

  private patch(id: string, patch: Record<string, true | null>): Refusal | undefined {
    const message = this.find(id);
    if (message === undefined) return { type: "notFound" };
    const places = new Set(placesOf(message));
    const kept = new Set(Object.keys(message.keywords));
    const said: string[] = [];
    for (const [path, value] of Object.entries(patch)) {
      const [property = "", name = ""] = path.split("/");
      if (property === "keywords") {
        said.push(`${value === true ? "+" : "-"}${name}`);
        if (value === true) kept.add(name);
        else kept.delete(name);
      } else if (value === true) places.add(name);
      else places.delete(name);
    }
    const keywords = Object.fromEntries([...kept].map((name) => [name, true as const]));
    const [folder = "", ...others] = places;
    if (others.length > 0) return { type: "invalidProperties" };
    if (!this.data.folders.some((one) => one.id === folder)) return { type: "notFound" };
    if (folder !== message.folder) said.push(`${this.nameOf(message.folder)} to ${this.nameOf(folder)}`);
    if (folder === message.folder && JSON.stringify(Object.keys(keywords).sort()) === JSON.stringify(Object.keys(message.keywords).sort())) return undefined;
    // Of what is so already, or is somewhere else, there is nothing to refuse.
    const refusal = this.refuses(message);
    if (refusal !== undefined) return refusal;
    for (const what of said) this.did.push({ blob: message.blob, what });
    const snoozed = this.data.folders.find(({ name }) => name === SNOOZED)?.id;
    if (message.folder === snoozed && folder !== snoozed) this.snoozes.delete(id);
    this.change((touch) => {
      Object.assign(message, { folder, keywords });
      touch(message);
    });
    return undefined;
  }
}
