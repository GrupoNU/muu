import { ApiError, apiErrorFromThrown } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import { MailApiError } from "@muu/core/mail/api";
import { isBlockedAttachment } from "@muu/core/mail/blockedExtensions";
import { createMessage, fetchSubmissions, findByMessageId, isMessage, ownSubmission, submitOnce } from "@muu/core/mail/delivery";
import type { Email, Mailbox, MailboxRole } from "@muu/core/mail/types";
import {
  cancelSubmission,
  deleteMessages,
  destroyMessages,
  maxAttachmentsSize,
  maxUploadSize,
  refetchEmails,
  uploadUrlFor,
  type Identity,
  type SetError,
} from "@muu/core/mail/write";

import { accountKey, type AccountKey, type AccountRef } from "../state/accounts";
import {
  assemble,
  isEmptyDraft,
  obstacleTo,
  type DraftFile,
  type LocalDraft,
  type MadeMessage,
  type Obstacle,
  type Quote,
  type Sending,
  type ServerCopy,
  type SignatureText,
} from "./draft";
import type { DraftFolder, FolderEvent } from "./draftFiles";
import type { FileUpload } from "./fileBody";

/** An hour that is not the same here and there, each as it is told. */
export interface ClockGap {
  readonly here: Date;
  readonly there: Date;
}

/** An account that can be asked right now. */
export interface Reach {
  readonly client: JmapClient;
  readonly fetchImpl: typeof fetch;
  readonly readOnly: boolean;
  readonly mailboxes: readonly Mailbox[];
  readonly identities: readonly Identity[];
  /** How long a message can be called back, in seconds. */
  readonly undoSeconds: number;
}

/** What the phone offers to it. */
export interface Desk {
  readonly files: DraftFolder;
  /** Undefined while the account cannot be used: no network yet, session over, mailbox suspended. */
  readonly reach: (account: AccountRef) => Reach | undefined;
  readonly random: () => string;
  /** The body of a request that is a file of ours, read as it is sent. */
  readonly upload: (file: FileUpload) => BodyInit;
  /** Takes out of our copy of a file where it was made. False when it may still say so. */
  readonly forgetPlace: (path: string, type: string) => Promise<boolean>;
  readonly now?: () => number;
  readonly setTimer?: (work: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

/** Something that happened to a message that nobody may be looking at. */
export type WritingEvent =
  | { readonly kind: "sent"; readonly id: string }
  | { readonly kind: "scheduled"; readonly id: string; readonly sendAt: string }
  /** It was called back in time, and can be written again. */
  | { readonly kind: "back"; readonly id: string }
  | { readonly kind: "tooLate"; readonly id: string }
  | { readonly kind: "refused"; readonly id: string }
  | { readonly kind: "saved"; readonly id: string }
  /** The app was closed behind the camera, and is back with the picture: the person goes on where they were. */
  | { readonly kind: "resumed"; readonly id: string };

export interface WritingState {
  readonly loaded: boolean;
  readonly drafts: ReadonlyMap<string, LocalDraft>;
  /** On screen, by id. */
  readonly open: ReadonlySet<string>;
  /** Bytes sent of the file being uploaded. */
  readonly progress: Readonly<Record<string, number>>;
  /** Until when each message can be called back, by this phone's clock. */
  readonly undoUntil: Readonly<Record<string, number>>;
  /** What could not be done for a reason that passes, and is tried again. */
  readonly waiting: ReadonlySet<string>;
  /** Drafts whose last change is not stored on the phone: there is no room, or no key. */
  readonly unstored: ReadonlySet<string>;
  readonly event: (WritingEvent & { readonly count: number }) | undefined;
}

export type SendAnswer = Obstacle | "changedElsewhere" | "sending" | undefined;

/** Written on the phone this soon after a change. */
const STORE_MS = 400;
/** And in Drafts after this much quiet, or this long without any. */
const SAVE_QUIET_MS = 8_000;
const SAVE_MOST_MS = 60_000;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** After the time to undo, how often to ask whether it left. */
const ASK_MS = [1_500, 4_000, 10_000, 30_000, 60_000];
/** The most a file may have while the server's own limit is not known: its default. */
const MOST_BYTES = 50_000_000;
/** This much apart, an hour chosen here is not the hour that was meant. */
const CLOCK_MS = 2 * 60_000;
/** And this close, a date is the one that was asked for: the server's has no milliseconds. */
const SAME_DATE_MS = 2_000;
/** Copies kept on the phone of drafts that are safe in Drafts. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

type Change = (draft: LocalDraft) => LocalDraft;

/** Drops a property: with exactOptionalPropertyTypes, undefined is not absent. */
function without(draft: LocalDraft, ...keys: readonly (keyof LocalDraft)[]): LocalDraft {
  const next = { ...draft };
  for (const key of keys) Reflect.deleteProperty(next, key);
  return next;
}

/**
 * Every message being written on this phone, until the server has it for good.
 *
 * Three promises, and where each one is kept:
 *
 *   - **Nothing is sent twice.** A message is made once under a Message-ID that is
 *     stored first, and submitted by {@link submitOnce}. After any doubt the
 *     server is asked what it has, and only then something is done. Each message
 *     on the server is submitted at most once: what was called back is made again.
 *   - **Nothing is lost.** Every change is stored on the phone in under half a
 *     second, and a draft leaves it only when the server accepted the message or
 *     the person threw it away.
 *   - **Nothing goes to another account.** A draft carries the full name of its
 *     account, and {@link Desk.reach} is only ever asked for that one.
 *
 * It holds nothing back: the time to undo and the date of a message are the
 * server's. The clock here only decides how long the button is on the screen. A
 * date is chosen on this clock, though: with a wrong one the message would leave at
 * another hour, perhaps at once, so it is compared with the server's before asking,
 * and "scheduled" is only said of the date that the server answers.
 */
export class Writing {
  private state: WritingState = {
    loaded: false,
    drafts: new Map(),
    open: new Set(),
    progress: {},
    undoUntil: {},
    waiting: new Set(),
    unstored: new Set(),
    event: undefined,
  };
  private readonly listeners = new Set<() => void>();
  /** One thing at a time for each draft. */
  private readonly lines = new Map<string, Promise<void>>();
  /** The same for what is written on the phone. */
  private readonly disk = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, unknown>();
  private readonly dirtySince = new Map<string, number>();
  private readonly tries = new Map<string, number>();
  /** Requests nobody made yet. Anything not here may have been. */
  private readonly fresh = new Set<string>();
  private uploading: { readonly id: string; readonly file: string; readonly stop: AbortController } | undefined;
  private events = 0;
  constructor(private readonly desk: Desk) {
    desk.files.subscribe((event) => {
      this.follow(event);
    });
    desk.files.beforeClosing?.(({ signInId, accountId }) =>
      this.flush(({ account }) => account.signInId === signInId && account.accountId === accountId),
    );
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): WritingState => this.state;

  /** Stops doing things by itself. {@link load} and {@link resume} go on. */
  close(): void {
    for (const timer of this.timers.values()) this.clear(timer);
    this.timers.clear();
    this.uploading?.stop.abort();
  }

  find(id: string): LocalDraft | undefined {
    return this.state.drafts.get(id);
  }

  /** The draft on this phone whose copy on the server is this message. */
  ofEmail(account: AccountKey, emailId: string): LocalDraft | undefined {
    return [...this.state.drafts.values()].find(
      (draft) =>
        accountKey(draft.account) === account &&
        draft.discarded === undefined &&
        (draft.saved?.emailId === emailId || (draft.old ?? []).some((copy) => copy.emailId === emailId)),
    );
  }

  // -------------------------------------------------------------------------
  // the state, in memory and on the phone
  // -------------------------------------------------------------------------

  private now(): number {
    return (this.desk.now ?? Date.now)();
  }

  private patch(change: Partial<WritingState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private say(event: WritingEvent): void {
    this.events += 1;
    this.patch({ event: { ...event, count: this.events } });
  }

  private put(draft: LocalDraft): void {
    this.patch({ drafts: new Map(this.state.drafts).set(draft.id, draft) });
  }

  private change(id: string, change: Change): LocalDraft | undefined {
    const draft = this.find(id);
    if (draft === undefined) return undefined;
    const next = change(draft);
    if (next !== draft) this.put(next);
    return next;
  }

  /** Changes it, and returns when the change is on the phone. Rejects when it could not be. */
  private async keep(id: string, change: Change): Promise<LocalDraft> {
    const next = this.change(id, change);
    if (next === undefined) throw new Gone();
    await this.store(id);
    return this.find(id) ?? next;
  }

  /** Writes what there is now. In order: an older state never lands on a newer one. */
  private store(id: string): Promise<void> {
    this.stopTimer(`store ${id}`);
    const before = this.disk.get(id) ?? Promise.resolve();
    const write = before
      .catch(() => undefined)
      .then(async () => {
        const draft = this.find(id);
        if (draft === undefined) return;
        try {
          await this.desk.files.save(draft);
          this.mark("unstored", id, false);
        } catch (error) {
          this.mark("unstored", id, true);
          throw error;
        }
      });
    this.disk.set(id, write);
    return write;
  }

  private mark(which: "waiting" | "unstored" | "open", id: string, on: boolean): void {
    if (this.state[which].has(id) === on) return;
    const next = new Set(this.state[which]);
    if (on) next.add(id);
    else next.delete(id);
    this.patch({ [which]: next });
  }

  private startTimer(name: string, ms: number, work: () => void): void {
    this.stopTimer(name);
    const start = this.desk.setTimer ?? setTimeout;
    this.timers.set(
      name,
      start(() => {
        this.timers.delete(name);
        work();
      }, ms),
    );
  }

  private clear(timer: unknown): void {
    (this.desk.clearTimer ?? ((one: unknown) => { clearTimeout(one as number); }))(timer);
  }

  private stopTimer(name: string): void {
    const timer = this.timers.get(name);
    if (timer === undefined) return;
    this.timers.delete(name);
    this.clear(timer);
  }

  /** Waits for its turn. What fails here has already been written down as such. */
  private queue(id: string, work: () => Promise<void>): Promise<void> {
    const line = (this.lines.get(id) ?? Promise.resolve()).then(work).catch((error: unknown) => {
      if (error instanceof Gone) return;
      this.later(id, error);
    });
    this.lines.set(id, line);
    return line;
  }

  /** Something that will be done again: soon, or when there is a reason to. */
  private later(id: string, error: unknown): void {
    if (this.find(id) === undefined) return;
    this.mark("waiting", id, true);
    const { kind } = error instanceof Unreachable ? { kind: "network" as const } : apiErrorFromThrown(error);
    // Nothing will change by itself: the session is over, or the mailbox is closed.
    if (error instanceof Unreachable || kind === "invalid-credentials" || kind === "not-provisioned") return;
    const tries = this.tries.get(id) ?? 0;
    this.tries.set(id, tries + 1);
    this.startTimer(`again ${id}`, RETRY_MS[Math.min(tries, RETRY_MS.length - 1)] ?? 60_000, () => {
      this.goOn(id);
    });
  }

  private went(id: string): void {
    this.tries.delete(id);
    this.stopTimer(`again ${id}`);
    this.mark("waiting", id, false);
  }

  private reach(draft: Pick<LocalDraft, "account">): Reach {
    const reach = this.desk.reach(draft.account);
    if (reach === undefined) throw new Unreachable();
    return reach;
  }

  // -------------------------------------------------------------------------
  // the phone: starting, and accounts that come and go
  // -------------------------------------------------------------------------

  /** Reads what was being written, and goes on with it. */
  async load(signInIds: readonly string[]): Promise<void> {
    await this.take(await this.desk.files.load(signInIds));
    this.patch({ loaded: true });
  }

  /** What was found on the phone, now that it can be read, goes on from where it was. */
  private async take(found: readonly LocalDraft[]): Promise<void> {
    const drafts = new Map<string, LocalDraft>();
    for (const draft of found) {
      if (this.state.drafts.has(draft.id)) continue;
      if (this.isSpent(draft)) {
        void this.desk.files.remove(draft).catch(() => undefined);
        continue;
      }
      drafts.set(draft.id, {
        ...draft,
        // The app was closed while it was being copied.
        files: draft.files.map((file) =>
          file.copy === undefined && file.blobId === undefined && file.problem === undefined && file.awaited === undefined ? { ...file, problem: "gone" as const } : file,
        ),
      });
    }
    // In one step: whatever happens meanwhile happens to what is here.
    this.patch({ drafts: new Map([...this.state.drafts, ...drafts]) });
    for (const { id, files } of drafts.values()) {
      const awaited = files.find((file) => file.awaited !== undefined)?.awaited;
      if (awaited === undefined) continue;
      await this.photoTaken(id, await this.desk.files.size(awaited));
      this.say({ kind: "resumed", id });
    }
    this.resume();
  }

  /** Safe in Drafts for long enough, and nobody came back to it here. */
  private isSpent({ sending, saved, edits, discarded, updatedAt, cameBack }: LocalDraft): boolean {
    return cameBack === undefined && sending === undefined && discarded === undefined && saved?.edits === edits && this.now() - updatedAt > KEEP_MS;
  }

  /** There may be a way to the servers now: the app is in front, the network or an account came back. */
  resume(): void {
    for (const draft of this.state.drafts.values()) {
      if (this.isPending(draft)) this.goOn(draft.id);
    }
    this.upload();
  }

  /** There is something to do about it without the person. */
  private isPending(draft: LocalDraft): boolean {
    if (draft.discarded === true || draft.refile !== undefined) return true;
    if (draft.sending !== undefined) return draft.sending.stage !== "refused";
    return !this.state.open.has(draft.id) && !isEmptyDraft(draft) && draft.saved?.edits !== draft.edits;
  }

  private goOn(id: string): void {
    void this.queue(id, async () => {
      const draft = this.find(id);
      if (draft?.discarded === true) return this.throwAway(id);
      // Among the sent ones it says something that is not true. Before anything else.
      if (draft?.refile !== undefined && (draft.sending === undefined || draft.sending.stage === "refused")) {
        await this.settle(id, this.reach(draft));
        this.went(id);
      }
      return draft?.sending === undefined ? this.save(id) : this.advance(id);
    });
  }

  private follow(event: FolderEvent): void {
    if (event.kind === "opened") {
      if (event.drafts.length > 0) void this.take(event.drafts);
      return;
    }
    const gone = event.kind === "moved" ? event.from : event.signInId;
    const only = event.kind === "closed" ? event.accountId : undefined;
    const mine = [...this.state.drafts.values()].filter(
      ({ account }) => account.signInId === gone && (only === undefined || account.accountId === only),
    );
    const drafts = new Map(this.state.drafts);
    for (const { id, files } of mine) {
      if (this.uploading?.id === id) this.uploading.stop.abort();
      for (const name of [`store ${id}`, `save ${id}`, `again ${id}`]) this.stopTimer(name);
      drafts.delete(id);
      if (event.kind === "erased") for (const { awaited } of files) if (awaited !== undefined) void this.desk.files.eraseCopy(awaited);
    }
    this.patch({ drafts });
    if (event.kind === "moved") {
      void this.desk.files.loadOf(event.to).then((found) => {
        const next = new Map(this.state.drafts);
        for (const draft of found) if (!next.has(draft.id)) next.set(draft.id, draft);
        this.patch({ drafts: next });
        this.resume();
      });
    }
  }

  // -------------------------------------------------------------------------
  // writing
  // -------------------------------------------------------------------------

  /** Takes a new draft. It is not on the phone until somebody changes it. */
  async begin(draft: LocalDraft, quote?: Quote): Promise<void> {
    this.put(draft);
    this.mark("open", draft.id, true);
    // If it cannot be, storing the first change says so.
    void this.desk.files.prepare?.(draft.account).catch(() => undefined);
    if (quote !== undefined) await this.desk.files.saveQuote(draft, quote);
  }

  reopen(id: string): void {
    this.mark("open", id, true);
    if (this.find(id)?.cameBack === undefined) return;
    this.change(id, (draft) => without(draft, "cameBack"));
    void this.store(id).catch(() => undefined);
  }

  /** What its notice says now. Undefined: it has nothing more to say. On the phone when it resolves. */
  async told(id: string, how: string | undefined): Promise<void> {
    this.change(id, (draft) => (draft.notice === undefined ? draft : how === undefined ? without(draft, "notice") : { ...draft, notice: { ...draft.notice, told: how } }));
    await this.store(id).catch(() => undefined);
  }

  /** The person changed something. Nothing changes once it is on its way. */
  edit(id: string, change: Change): void {
    const draft = this.find(id);
    if (draft === undefined || draft.sending !== undefined || draft.discarded === true) return;
    const next = change(draft);
    if (next === draft) return;
    this.put({ ...next, edits: draft.edits + 1, updatedAt: this.now(), ...(this.state.open.has(id) ? { onScreen: true } : {}) });
    if (!this.timers.has(`store ${id}`)) {
      this.startTimer(`store ${id}`, STORE_MS, () => void this.store(id).catch(() => undefined));
    }
    this.saveSoon(id);
  }

  private saveSoon(id: string): void {
    const since = this.dirtySince.get(id) ?? this.now();
    this.dirtySince.set(id, since);
    this.startTimer(`save ${id}`, Math.max(0, Math.min(SAVE_QUIET_MS, since + SAVE_MOST_MS - this.now())), () => {
      void this.queue(id, () => this.save(id));
    });
  }

  /** Writes on the phone what is not there yet: the app is leaving the screen. */
  async flush(which: (draft: LocalDraft) => boolean = () => true): Promise<void> {
    await Promise.all(
      [...this.state.drafts.values()].filter(which).map(async ({ id }) => {
        const write = this.timers.has(`store ${id}`) || this.state.unstored.has(id) ? this.store(id) : this.disk.get(id);
        await write?.catch(() => undefined);
      }),
    );
  }

  /** The app left the screen: from here on the system may close it. */
  async leaveScreen(): Promise<void> {
    await this.flush();
    for (const id of this.state.open) if (this.timers.has(`save ${id}`)) void this.queue(id, () => this.save(id));
  }

  /** The person closed the editor. What they wrote goes to Drafts; an empty one is gone. */
  leave(id: string): void {
    this.mark("open", id, false);
    const draft = this.find(id);
    if (draft === undefined || draft.sending !== undefined || draft.discarded === true) return;
    if (isEmptyDraft(draft) && draft.saved === undefined) {
      void this.forget(id);
      return;
    }
    if (draft.onScreen !== undefined) {
      this.change(id, (one) => without(one, "onScreen"));
      void this.store(id).catch(() => undefined);
    }
    if (draft.saved?.edits === draft.edits) return;
    void this.queue(id, async () => {
      await this.save(id);
      if (this.find(id)?.saved !== undefined) this.say({ kind: "saved", id });
    });
  }

  /** Throws it away, here and in Drafts. */
  discard(id: string): void {
    const draft = this.find(id);
    if (draft === undefined || draft.sending !== undefined) return;
    this.mark("open", id, false);
    if (this.uploading?.id === id) this.uploading.stop.abort();
    this.stopTimer(`save ${id}`);
    this.change(id, (one) => ({ ...one, discarded: true }));
    void this.queue(id, async () => {
      await this.store(id).catch(() => undefined);
      await this.throwAway(id);
    });
  }

  private async throwAway(id: string): Promise<void> {
    const draft = this.find(id);
    if (draft === undefined) return;
    if (draft.saved !== undefined || draft.creating !== undefined || (draft.old ?? []).length > 0) {
      const reach = this.reach(draft);
      await this.settle(id, reach);
      const { saved } = this.find(id) ?? {};
      // Into Trash, where the person can still find it.
      if (saved !== undefined && (await this.isStillDraft(reach, draft, saved))) {
        const { failed } = await this.toTrash(reach, draft.account.accountId, saved.emailId);
        // The person threw it away. It is asked for again, for a while.
        if (isRefused(failed, saved.emailId) && (this.tries.get(id) ?? 0) < MOST_CLEANINGS) throw new MailApiError("the draft could not be thrown away");
      }
      await this.takeAway(id, reach);
    }
    await this.forget(id);
  }

  /** Off the phone. */
  private async forget(id: string): Promise<void> {
    const draft = this.find(id);
    if (draft === undefined) return;
    for (const name of [`store ${id}`, `save ${id}`, `again ${id}`]) this.stopTimer(name);
    this.dirtySince.delete(id);
    this.went(id);
    const drafts = new Map(this.state.drafts);
    drafts.delete(id);
    const { [id]: _until, ...undoUntil } = this.state.undoUntil;
    this.patch({ drafts, undoUntil });
    // After whatever was being written, which now finds nothing to write.
    await this.disk.get(id)?.catch(() => undefined);
    await this.desk.files.remove(draft).catch(() => undefined);
    this.disk.delete(id);
    this.lines.delete(id);
  }

  // -------------------------------------------------------------------------
  // its copy in Drafts
  // -------------------------------------------------------------------------

  private folder(reach: Reach, role: MailboxRole): string | undefined {
    return reach.mailboxes.find((mailbox) => mailbox.role === role)?.id;
  }

  /** The identity it is sent as: the one chosen, or the account's first. */
  identityOf(draft: LocalDraft, identities: readonly Identity[]): Identity | undefined {
    return draft.identityId === undefined ? identities[0] : identities.find(({ id }) => id === draft.identityId);
  }

  private async save(id: string): Promise<void> {
    this.stopTimer(`save ${id}`);
    let draft = this.find(id);
    if (draft === undefined || draft.sending !== undefined || draft.discarded === true) return;
    if (isEmptyDraft(draft) || draft.saved?.edits === draft.edits) return;
    const reach = this.reach(draft);
    // A mailbox that is only for reading takes no drafts either. It stays here.
    if (reach.readOnly) return;
    await this.settle(id, reach);
    await this.look(id, reach);
    draft = this.find(id);
    if (draft === undefined || draft.sending !== undefined) return;
    this.dirtySince.delete(id);
    const messageId = newMessageId(this.desk.random(), draft, this.identityOf(draft, reach.identities));
    const made = await this.make(id, reach, messageId);
    if (typeof made !== "string") {
      if (made.type === "blobNotFound" && (await this.recoverFiles(id, reach))) {
        this.upload();
        this.saveSoon(id);
      }
      // Not a reason to stop writing: it is safe on the phone, and sending will say why.
      return;
    }
    await this.adoptCopy(id, { emailId: made, messageId }, draft.edits);
    await this.takeAway(id, reach);
    this.went(id);
    if (!this.state.open.has(id)) await this.dropCopies(id);
  }

  /** What the draft on the server holds does not take room here, once nobody is writing it. */
  private async dropCopies(id: string): Promise<void> {
    const draft = this.find(id);
    if (draft === undefined || draft.sending !== undefined || draft.saved?.edits !== draft.edits) return;
    const held = draft.files.filter(({ copy, blobId }) => copy !== undefined && blobId !== undefined);
    if (held.length === 0) return;
    await this.keep(id, (one) => ({
      ...one,
      files: one.files.map((file) => {
        const { copy: _copy, ...rest } = file;
        return held.some((other) => other.id === file.id) ? rest : file;
      }),
    }));
    for (const { copy } of held) if (copy !== undefined) await this.desk.files.eraseCopy(copy);
  }

  /** Makes the message on the server. Its Message-ID is on the phone before anything is asked. */
  private async make(id: string, reach: Reach, messageId: string): Promise<string | SetError> {
    const draft = await this.keep(id, (one) => ({ ...one, creating: messageId }));
    const result = await this.create(draft, reach, messageId);
    if (result.kind === "created") return result.emailId;
    await this.keep(id, (one) => without(one, "creating"));
    return result.error;
  }

  private async create(draft: LocalDraft, reach: Reach, messageId: string): ReturnType<typeof createMessage> {
    const mailboxId = this.folder(reach, "drafts");
    if (mailboxId === undefined) return { kind: "refused", error: { type: "noDrafts" } };
    const identity = this.identityOf(draft, reach.identities);
    if (identity === undefined) return { kind: "refused", error: { type: "noIdentity" } };
    const quote = draft.quoted === true ? await this.desk.files.quote(draft) : undefined;
    // Without it the message would go out without what it answers, and nobody would know.
    if (draft.quoted === true && quote === undefined) return { kind: "refused", error: { type: "quoteLost" } };
    return createMessage(
      reach.client,
      draft.account.accountId,
      assemble(draft, {
        mailboxId,
        messageId,
        from: { name: identity.name === "" ? null : identity.name, email: identity.email },
        replyTo: identity.replyTo,
        quote,
      }),
    );
  }

  private adoptCopy(id: string, { emailId, messageId }: MadeMessage, edits: number): Promise<LocalDraft> {
    return this.keep(id, (draft) => ({
      ...without(draft, "creating"),
      saved: { emailId, messageId, ours: true, edits },
      ...(draft.saved === undefined ? {} : { old: [...(draft.old ?? []), copyOf(draft.saved)] }),
    }));
  }

  /** Finishes what an earlier try left open, before anything new. */
  private async settle(id: string, reach: Reach): Promise<void> {
    const draft = this.find(id);
    if (draft === undefined) return;
    const { creating, refile } = draft;
    const { accountId } = draft.account;
    const drafts = this.folder(reach, "drafts");
    if (creating !== undefined && drafts !== undefined) {
      const found = await findByMessageId(reach.client, accountId, drafts, creating, { far: true });
      await this.keep(id, (one) => ({
        ...without(one, "creating"),
        ...(found.length === 0 ? {} : { old: [...(one.old ?? []), ...found.map(({ id: emailId }) => ({ emailId, messageId: creating, ours: true }))] }),
      }));
    }
    if (refile !== undefined && drafts !== undefined) {
      const where = await this.whereIs(reach, accountId, refile);
      if (where !== undefined) {
        const response = await reach.client.call([
          ["Email/set", { accountId, update: { [where]: { mailboxIds: { [drafts]: true }, "keywords/$draft": true } } }, "r"],
        ]);
        const [name, answer] = response.methodResponses[0] ?? [];
        const refused = (answer?.notUpdated as Readonly<Record<string, SetError>> | null | undefined)?.[where];
        if (name !== "Email/set" || refused !== undefined) throw new MailApiError("the message could not be put back in Drafts");
      }
      await this.keep(id, (one) => {
        const next = without(one, "refile");
        if (one.saved?.emailId !== refile.emailId || where === refile.emailId) return next;
        // Under another id now, or nowhere: then what the phone has is made again.
        return where === undefined ? without(next, "saved") : { ...next, saved: { ...one.saved, emailId: where } };
      });
    }
  }

  /** The id a message has now: the one it had, unless that names another one or none. */
  private async whereIs(reach: Reach, accountId: string, { emailId, messageId }: MadeMessage): Promise<string | undefined> {
    const [email] = await refetchEmails(reach.client, accountId, [emailId], ["id", "messageId"]);
    if (email !== undefined && isMessage(email, messageId)) return emailId;
    for (const role of ["sent", "drafts"] as const) {
      const mailbox = this.folder(reach, role);
      const [found] = mailbox === undefined ? [] : await findByMessageId(reach.client, accountId, mailbox, messageId, { far: true });
      if (found !== undefined) return found.id;
    }
    return undefined;
  }

  private toTrash(reach: Reach, accountId: string, emailId: string): ReturnType<typeof deleteMessages> {
    return deleteMessages(reach.client, accountId, [emailId], { trashMailboxId: this.folder(reach, "trash"), forever: false });
  }

  /** That one, and not whatever has its id since the server was restored from a backup. */
  private async isStillDraft({ client, mailboxes }: Reach, { account }: LocalDraft, { emailId, messageId }: ServerCopy): Promise<boolean> {
    const [email] = await refetchEmails(client, account.accountId, [emailId], ["id", "keywords", "mailboxIds", "messageId"]);
    const drafts = mailboxes.find(({ role }) => role === "drafts")?.id;
    if (email === undefined || messageId === undefined || !isMessage(email, messageId)) return false;
    return email.keywords?.$draft === true && drafts !== undefined && email.mailboxIds?.[drafts] === true;
  }

  /** Whether its copy was sent, changed or thrown away from another device meanwhile. */
  private async look(id: string, reach: Reach): Promise<void> {
    const draft = this.find(id);
    if (draft?.saved === undefined) return;
    if (await this.isStillDraft(reach, draft, draft.saved)) return;
    await this.keep(id, (one) => ({ ...without(one, "saved"), changedElsewhere: true }));
  }

  /**
   * Takes away the earlier copies, one draft instead of twenty. Only what is
   * still a draft in Drafts: what became anything else is not ours to touch.
   * One we made goes for good; one the person made somewhere else, to Trash.
   */
  private async takeAway(id: string, reach: Reach): Promise<void> {
    const draft = this.find(id);
    const { accountId } = draft?.account ?? { accountId: "" };
    for (const copy of draft?.old ?? []) {
      try {
        if (draft !== undefined && (await this.isStillDraft(reach, draft, copy))) {
          for (let times = copy.ours ? 2 : 1; times > 0; times -= 1) {
            // Into Trash. And out of it, for one of ours, with a destroy: it erases what is there.
            const { failed } = await (times === 2 || !copy.ours ? this.toTrash(reach, accountId, copy.emailId) : destroyMessages(reach.client, accountId, [copy.emailId]));
            if (isRefused(failed, copy.emailId)) throw new MailApiError("an earlier copy could not be taken away");
          }
        }
      } catch (error) {
        // It stays on the list for the next time.
        if (draft?.sending?.stage === "gone") throw error;
        return;
      }
      await this.keep(id, (one) => {
        const old = (one.old ?? []).filter(({ emailId }) => emailId !== copy.emailId);
        return old.length === 0 ? without(one, "old") : { ...one, old };
      });
    }
  }

  // -------------------------------------------------------------------------
  // files
  // -------------------------------------------------------------------------

  /** What the server takes, in bytes. */
  limits(account: AccountRef): { readonly each: number | undefined; readonly together: number | undefined } {
    const session = this.desk.reach(account)?.client.currentSession;
    const mine = session?.accounts[account.accountId]?.accountCapabilities;
    return {
      each: maxUploadSize(session?.capabilities),
      together: maxAttachmentsSize(mine) ?? maxAttachmentsSize(session?.capabilities),
    };
  }

  /**
   * Adds a file somebody chose. `copy` brings it into the app: until it has, the
   * file is another app's, that may take it back at any time.
   */
  async attach(id: string, file: { readonly id?: string; readonly name: string; readonly type: string; readonly size: number }, copy: (path: string, most: number) => Promise<number>): Promise<void> {
    const draft = this.find(id);
    if (draft === undefined || draft.sending !== undefined) return;
    const { each = MOST_BYTES, together = MOST_BYTES } = this.limits(draft.account);
    const rest = together - draft.files.reduce((sum, one) => sum + (one.problem === undefined ? one.size : 0), 0);
    const fileId = file.id ?? this.desk.random();
    const type = plainType(file.type);
    const problemOf = (size: number): DraftFile["problem"] =>
      isBlockedAttachment(file.name) ? "blocked" : size > Math.min(each, together) ? "tooLarge" : size > rest ? "tooMuch" : undefined;
    const known = problemOf(file.size);
    this.edit(id, (one) => ({
      ...one,
      files: [...one.files, { id: fileId, ...file, type, size: Math.max(0, file.size), ...(known === undefined ? {} : { problem: known }) }],
    }));
    if (known !== undefined) return;
    let path = "";
    let end: Partial<DraftFile>;
    try {
      await this.desk.files.prepare?.(draft.account);
      path = this.desk.files.copyPath(draft, fileId);
      const size = await copy(path, Math.min(each, together));
      const problem = problemOf(size);
      end = problem === undefined ? { copy: path, size, ...(await this.forgetPlace(path, type)) } : { problem, size };
    } catch (error) {
      const { code } = error as { readonly code?: unknown };
      end = { problem: code === "ERR_TOO_LARGE" ? "tooLarge" : code === "ERR_NO_ROOM" ? "noRoom" : "unreadable" };
    }
    if (end.copy === undefined && path !== "") await this.desk.files.eraseCopy(path);
    // Taken off, or the whole draft gone, while it was copied.
    if (this.find(id)?.files.some((one) => one.id === fileId) !== true) {
      await this.desk.files.eraseCopy(path);
      return;
    }
    this.setFile(id, fileId, end);
    await this.fileSettled(id);
  }

  /** What the card has to say about where a photo was taken, once our copy does not. */
  private async forgetPlace(path: string, type: string): Promise<Pick<DraftFile, "located">> {
    const gone = await this.desk.forgetPlace(path, type).catch(() => false);
    return gone ? {} : { located: true };
  }

  /** A file is here, or it is known that it will not be. A message that was sent meanwhile waits for this. */
  private async fileSettled(id: string): Promise<void> {
    await this.store(id).catch(() => undefined);
    this.upload();
    if (this.find(id)?.sending !== undefined) this.goOn(id);
  }

  /**
   * The camera is about to open, and the system may close this app behind it. The
   * picture has its place in the draft, on the phone, before that.
   */
  async expectPhoto(id: string, photo: { readonly id: string; readonly path: string; readonly name: string }): Promise<void> {
    this.edit(id, (draft) => ({
      ...draft,
      files: [...draft.files, { id: photo.id, name: photo.name, type: "image/jpeg", size: 0, awaited: photo.path }],
    }));
    await this.store(id);
  }

  /** The camera closed, or the app is back after being closed itself: there is a picture, or there is not (-1). */
  async photoTaken(id: string, size: number): Promise<void> {
    const draft = this.find(id);
    const photo = draft?.files.find(({ awaited }) => awaited !== undefined);
    if (draft === undefined || photo?.awaited === undefined) return;
    const { awaited, ...rest } = photo;
    // Out of the folder that the camera could write to.
    let path: string;
    try {
      path = this.desk.files.copyPath(draft, photo.id);
    } catch {
      // Its account closed behind the camera. The picture waits where it is, for when it opens.
      return;
    }
    if (size > 0) await this.desk.files.move(awaited, path);
    // The app was closed just after doing that.
    else size = Math.max(size, await this.desk.files.size(path));
    await this.desk.files.eraseCopy(awaited);
    const { each = MOST_BYTES, together = MOST_BYTES } = this.limits(draft.account);
    const others = draft.files.reduce((sum, one) => sum + (one.problem === undefined ? one.size : 0), 0);
    const problem = size > Math.min(each, together) ? "tooLarge" : size > together - others ? "tooMuch" : undefined;
    const place = size > 0 && problem === undefined ? await this.forgetPlace(path, photo.type) : {};
    this.change(id, (one) => ({
      ...one,
      files: one.files.flatMap((file) =>
        file.id !== photo.id ? [file] : size <= 0 ? [] : [{ ...rest, size, ...(problem === undefined ? { copy: path, ...place } : { problem }) }],
      ),
    }));
    if (size <= 0 || problem !== undefined) await this.desk.files.eraseCopy(path);
    await this.fileSettled(id);
  }

  /**
   * The person chose to write it from another of their accounts. What the first
   * one had of it goes: on the phone now, and on its server as soon as it can be.
   */
  moveTo(id: string, account: AccountRef, identityId: string, signature: SignatureText | undefined): Promise<void> {
    return this.queue(id, async () => {
      const before = this.find(id);
      if (before === undefined || before.sending !== undefined || before.files.length > 0) return;
      await this.keep(id, (one) => ({
        ...without(one, "saved", "creating", "old", "refile", "changedElsewhere", "signature"),
        account,
        identityId,
        edits: one.edits + 1,
        ...(signature === undefined ? {} : { signature }),
      }));
      const left: LocalDraft = { ...before, id: this.desk.random(), discarded: true };
      await this.desk.files.remove(before).catch(() => undefined);
      if (before.saved === undefined && before.creating === undefined && before.old === undefined) return;
      this.put(left);
      await this.store(left.id).catch(() => undefined);
      this.goOn(left.id);
    });
  }

  detach(id: string, fileId: string): void {
    const file = this.find(id)?.files.find((one) => one.id === fileId);
    if (file === undefined || this.find(id)?.sending !== undefined) return;
    if (this.uploading?.file === fileId) this.uploading.stop.abort();
    this.edit(id, (draft) => ({ ...draft, files: draft.files.filter((one) => one.id !== fileId) }));
    if (file.copy !== undefined) void this.desk.files.eraseCopy(file.copy);
  }

  private setFile(id: string, fileId: string, change: Partial<DraftFile>): void {
    this.change(id, (draft) => ({
      ...draft,
      files: draft.files.map((one) => (one.id === fileId ? { ...one, ...change } : one)),
    }));
  }

  /** The next file to upload, those of a message on its way first. One at a time. */
  private upload(): void {
    if (this.uploading !== undefined) return;
    const waiting = [...this.state.drafts.values()]
      .filter((draft) => draft.discarded === undefined && draft.sending?.stop === undefined && this.desk.reach(draft.account) !== undefined)
      .sort((a, b) => Number(b.sending !== undefined) - Number(a.sending !== undefined));
    for (const draft of waiting) {
      const file = draft.files.find(isWaiting);
      if (file === undefined || this.timers.has(`upload ${file.id}`)) continue;
      void this.uploadOne(draft, file);
      return;
    }
  }

  private async uploadOne(draft: LocalDraft, file: DraftFile): Promise<void> {
    const stop = new AbortController();
    this.uploading = { id: draft.id, file: file.id, stop };
    const progress = (bytes: number | undefined): void => {
      const { [file.id]: _before, ...others } = this.state.progress;
      this.patch({ progress: bytes === undefined ? others : { ...others, [file.id]: bytes } });
    };
    progress(0);
    let shown = 0;
    let end: Partial<DraftFile> | undefined;
    try {
      const { client, fetchImpl } = this.reach(draft);
      const url = draft.account.server + uploadUrlFor(client.currentSession?.uploadUrl, draft.account.accountId);
      const response = await fetchImpl(url, {
        method: "POST",
        // Of a draft kept by an earlier build it may be anything.
        headers: { "Content-Type": plainType(file.type) },
        body: this.desk.upload({
          path: file.copy ?? "",
          size: file.size,
          onProgress: (bytes) => {
            // Each hundredth, and not each piece.
            if (bytes - shown < file.size / 100 || stop.signal.aborted) return;
            shown = bytes;
            progress(bytes);
          },
        }),
        signal: stop.signal,
      });
      if (response.ok) {
        const { blobId } = (await response.json()) as { readonly blobId?: unknown };
        if (typeof blobId === "string" && blobId !== "") end = { blobId };
      } else if (response.status === 413) end = { problem: "tooLarge" };
      else if (response.status < 500 && response.status !== 429 && response.status !== 408) end = { problem: "refused" };
    } catch (error) {
      if ((error as { readonly code?: unknown }).code === "ERR_FILE") end = { problem: "gone" };
    }
    this.uploading = undefined;
    progress(undefined);
    if (stop.signal.aborted) {
      this.upload();
      return;
    }
    if (end === undefined) {
      const tries = this.tries.get(file.id) ?? 0;
      this.tries.set(file.id, tries + 1);
      this.mark("waiting", draft.id, true);
      this.startTimer(`upload ${file.id}`, RETRY_MS[Math.min(tries, RETRY_MS.length - 1)] ?? 60_000, () => {
        this.upload();
      });
      return;
    }
    this.tries.delete(file.id);
    if (this.find(draft.id)?.sending !== undefined) {
      this.setFile(draft.id, file.id, end);
      await this.store(draft.id).catch(() => undefined);
      this.goOn(draft.id);
    } else {
      // One more change: the draft on the server may have been made without it.
      const change = end;
      this.edit(draft.id, (one) => ({
        ...one,
        files: one.files.map((other) => (other.id === file.id ? { ...other, ...change } : other)),
      }));
    }
    this.upload();
  }

  /**
   * The server let go of a file it had: it keeps loose ones for a day. Ours goes
   * up again; without one, it is taken out of the copy in Drafts.
   */
  private async recoverFiles(id: string, reach: Reach): Promise<boolean> {
    const draft = this.find(id);
    if (draft === undefined) return false;
    const parts: Email["attachments"] =
      draft.saved === undefined
        ? []
        : (await refetchEmails(reach.client, draft.account.accountId, [draft.saved.emailId], ["id", "attachments"]))[0]?.attachments;
    const left = [...(parts ?? [])];
    let changed = false;
    const files = draft.files.map((file): DraftFile => {
      const at = left.findIndex((part) => part.blobId !== null && part.name === file.name && part.size === file.size);
      const [part] = at < 0 ? [] : left.splice(at, 1);
      if (part?.blobId != null) {
        changed ||= part.blobId !== file.blobId;
        return { ...file, blobId: part.blobId };
      }
      if (file.copy === undefined) return file;
      changed = true;
      const { blobId: _gone, ...again } = file;
      return again;
    });
    if (changed) await this.keep(id, (one) => ({ ...one, files }));
    return changed;
  }

  // -------------------------------------------------------------------------
  // sending
  // -------------------------------------------------------------------------

  /**
   * The person pressed Send. What it returns is what is missing; nothing, when
   * it is on its way. A second press finds it on its way. `seed`: what the message is known by
   * outside of here. The same one, sent again, is the same message. `until`: when it is too late for it to leave.
   */
  send(id: string, options: { readonly sendAt?: string; readonly anyway?: boolean; readonly seed?: string; readonly until?: number } = {}): SendAnswer {
    const draft = this.find(id);
    if (draft === undefined || draft.discarded === true) return "sending";
    if (draft.sending !== undefined && draft.sending.stage !== "refused") return "sending";
    const obstacle = obstacleTo(draft);
    if (obstacle !== undefined) return obstacle;
    if (draft.changedElsewhere === true && options.anyway !== true) return "changedElsewhere";
    this.stopTimer(`save ${id}`);
    const { sendAt, seed, until } = options;
    // Chosen now, and the same in every try. Should this phone ever go back to
    // here, it finds by it that the message was sent, or the server does.
    const messageId = seed === undefined
      ? newMessageId(this.desk.random(), draft, this.identityOf(draft, this.desk.reach(draft.account)?.identities ?? []))
      : newMessageId(seed, draft, undefined);
    // One with a seed may have been sent already, before the phone forgot that it was: it is looked for first.
    if (seed === undefined) this.fresh.add(messageId);
    this.change(id, (one) => ({
      ...without(one, "changedElsewhere", "onScreen", "cameBack"),
      sending: { stage: "queued", messageId, ...(sendAt === undefined ? {} : { sendAt }), ...(until === undefined ? {} : { until }) },
      updatedAt: this.now(),
    }));
    this.mark("open", id, false);
    void this.queue(id, async () => {
      // Pressed, and on the phone, before anything else.
      await this.store(id);
      await this.advance(id);
    });
    this.upload();
    return undefined;
  }

  /**
   * The person wants it back. Whether that is still possible, only the server
   * knows: the answer comes as an event.
   */
  undo(id: string): void {
    const draft = this.find(id);
    if (draft?.sending === undefined) return;
    if (draft.sending.stage === "refused") {
      this.change(id, (one) => without(one, "sending"));
      void this.store(id).catch(() => undefined);
      this.say({ kind: "back", id });
      return;
    }
    if (this.uploading?.id === id) this.uploading.stop.abort();
    this.change(id, (one) => (one.sending === undefined ? one : { ...one, sending: { ...one.sending, stop: true } }));
    void this.store(id).catch(() => undefined);
    this.stopTimer(`again ${id}`);
    void this.queue(id, () => this.advance(id));
  }

  /** From wherever it is to the next place where somebody else has to act. */
  private async advance(id: string): Promise<void> {
    for (;;) {
      const draft = this.find(id);
      const { sending } = draft ?? {};
      if (draft === undefined || sending === undefined) return;
      // The step before could not be written down. Nothing more is asked until it
      // is: closed here, the app would go back to an older one, and repeat this.
      if (this.state.unstored.has(id)) await this.store(id);
      if (this.isTooLate(sending)) {
        // As if the person had called it back, and they are told.
        await this.keep(id, (one) => (one.sending === undefined ? one : { ...one, cameBack: "late", sending: { ...one.sending, stop: true } }));
        continue;
      }
      switch (sending.stage) {
        case "refused":
          return;
        case "queued":
          if (!(await this.begun(draft, sending))) return;
          break;
        case "creating":
          if (!(await this.created(draft, sending))) return;
          break;
        case "submitting":
          if (!(await this.submitted(draft, sending).catch((error: unknown) => this.another(id, error)))) return;
          break;
        case "submitted":
          if (!(await this.followed(draft, sending))) return;
          break;
        case "gone":
          await this.cleanUp(draft, sending);
          return;
      }
    }
  }

  /** The server may have it in the last of these steps, and then it says so. */
  private isTooLate({ stage, until, stop }: Sending): boolean {
    return until !== undefined && stop === undefined && this.now() > until && (stage === "queued" || stage === "creating" || stage === "submitting");
  }

  /**
   * The hour here and on the server, when they are not the same. Undefined too when
   * the server does not say: the date that it answers is compared later.
   */
  async clockGap(account: AccountRef): Promise<ClockGap | undefined> {
    const reach = this.desk.reach(account);
    if (reach === undefined) return undefined;
    const before = this.now();
    const there = await reach.client.serverTime();
    const after = this.now();
    if (there === undefined || (there > before - CLOCK_MS && there < after + CLOCK_MS)) return undefined;
    return { here: new Date(after), there: new Date(there) };
  }

  private refuse(id: string, code: string, detail?: string): Promise<LocalDraft> {
    this.went(id);
    const kept = this.keep(id, (one) => ({
      ...one,
      sending: { stage: "refused", code, ...(detail === undefined ? {} : { detail }) },
    }));
    this.say({ kind: "refused", id });
    return kept;
  }

  /** The id that was written down names another message now: nothing is done to that one. */
  private async another(id: string, error: unknown): Promise<false> {
    if (!(error instanceof Another)) throw error;
    await this.refuse(id, "unknownFate");
    return false;
  }

  /** Back to being written. */
  private async giveBack(id: string, change: Change = (one) => one): Promise<false> {
    await this.keep(id, (one) => without(change(one), "sending"));
    this.went(id);
    this.say({ kind: "back", id });
    return false;
  }

  /** Everything it needs is there, and it can be made. */
  private async begun(draft: LocalDraft, sending: Sending & { readonly stage: "queued" }): Promise<boolean> {
    const { id } = draft;
    if (sending.stop === true) {
      // One with a seed may have been asked for by an app that forgot it: it is looked for.
      const asked = !this.fresh.delete(sending.messageId) && sending.until !== undefined;
      return this.giveBack(id, (one) => (asked ? { ...one, creating: sending.messageId } : one));
    }
    if (draft.files.some(({ problem }) => problem !== undefined)) {
      await this.refuse(id, "files");
      return false;
    }
    if (draft.files.some((file) => file.blobId === undefined)) {
      this.upload();
      return false;
    }
    const reach = this.reach(draft);
    if (reach.readOnly) {
      await this.refuse(id, "readOnly");
      return false;
    }
    await this.settle(id, reach);
    await this.look(id, reach);
    if (this.find(id)?.changedElsewhere === true) {
      await this.refuse(id, "changedElsewhere");
      return false;
    }
    await this.keep(id, (one) =>
      one.sending === undefined ? one : { ...one, sending: { ...common(one.sending), stage: "creating", messageId: sending.messageId } },
    );
    return true;
  }

  private async created(draft: LocalDraft, sending: Sending & { readonly stage: "creating" }): Promise<boolean> {
    const { id } = draft;
    const { messageId } = sending;
    if (this.find(id)?.sending?.stop === true) {
      // At most it is a draft, that `settle` finds and takes away.
      const asked = !this.fresh.delete(messageId);
      return this.giveBack(id, (one) => (asked ? { ...one, creating: messageId } : one));
    }
    const reach = this.reach(draft);
    let emailId: string | undefined;
    // Asked for before, without an answer: it may be there. Among the sent ones
    // too, for a phone that knows less than what happened.
    if (!this.fresh.delete(messageId)) {
      for (const role of ["drafts", "sent"] as const) {
        const mailbox = this.folder(reach, role);
        if (mailbox === undefined || emailId !== undefined) continue;
        emailId = (await findByMessageId(reach.client, draft.account.accountId, mailbox, messageId, { far: true }))[0]?.id;
      }
    }
    if (emailId === undefined) {
      const result = await this.create(draft, reach, messageId);
      if (result.kind === "refused") {
        const { type, description } = result.error;
        if (type === "blobNotFound" && (await this.recoverFiles(id, reach))) {
          // It was refused, so it is not there.
          this.fresh.add(messageId);
          await this.keep(id, (one) =>
            one.sending === undefined ? one : { ...one, sending: { ...common(one.sending), stage: "queued", messageId } },
          );
          return true;
        }
        await this.refuse(id, type, description);
        return false;
      }
      ({ emailId } = result);
    }
    const made = emailId;
    if (this.find(id)?.sending?.stop === true) {
      await this.adoptCopy(id, { emailId: made, messageId }, draft.edits);
      return this.giveBack(id);
    }
    this.fresh.add(made);
    await this.keep(id, (one) =>
      one.sending === undefined
        ? one
        : { ...one, sending: { ...common(one.sending), stage: "submitting", messageId, emailId: made } },
    );
    return true;
  }

  private async submitted(draft: LocalDraft, sending: Sending & { readonly stage: "submitting" }): Promise<boolean> {
    const { id } = draft;
    const { emailId, messageId, sendAt } = sending;
    const reach = this.reach(draft);
    const { accountId } = draft.account;
    if (this.find(id)?.sending?.stop === true) {
      if (this.fresh.delete(emailId)) {
        await this.adoptCopy(id, { emailId, messageId }, draft.edits);
        return this.giveBack(id);
      }
      return this.pullBack(draft, reach, sending);
    }
    const identity = this.identityOf(draft, reach.identities);
    if (identity === undefined) {
      await this.refuse(id, "noIdentity");
      return false;
    }
    this.fresh.delete(emailId);
    const started = this.now();
    const result = await submitOnce(reach.client, accountId, {
      emailId,
      messageId,
      identityId: identity.id,
      sentMailboxId: this.folder(reach, "sent"),
      sendAt,
      ...(sendAt === undefined ? {} : { allow: async () => (await this.clockGap(draft.account)) === undefined }),
    });
    if (result.kind === "held") {
      await this.adoptCopy(id, { emailId, messageId }, draft.edits);
      await this.refuse(id, "clock");
      return false;
    }
    if (result.kind === "refused") {
      // It was made and it is a draft: the newest copy there is.
      await this.adoptCopy(id, { emailId, messageId }, draft.edits);
      await this.refuse(id, result.error.type, result.error.description);
      return false;
    }
    if (result.kind === "lost") {
      await this.refuse(id, "unknownFate");
      return false;
    }
    const { submission } = result;
    this.patch({ undoUntil: { ...this.state.undoUntil, [id]: started + reach.undoSeconds * 1000 } });
    // The date is the one that the server says. When it is another, it took the
    // message as one to send now, and like one it is followed, and can be undone.
    const dated = sendAt !== undefined && Math.abs(Date.parse(submission.sendAt) - Date.parse(sendAt)) <= SAME_DATE_MS;
    await this.keep(id, (one) => {
      const { sendAt: _asked, ...rest } = common(one.sending ?? sending);
      return {
        ...one,
        // It had been sent already, from another draft: this one is one too many.
        ...(submission.emailId === emailId ? {} : { old: [...(one.old ?? []), { emailId, messageId, ours: true }] }),
        sending: { ...rest, ...(dated ? { sendAt } : {}), stage: "submitted", messageId, emailId: submission.emailId, submissionId: submission.id },
      };
    });
    this.went(id);
    return true;
  }

  /** It may have been submitted, and the person wants it back. */
  private async pullBack(draft: LocalDraft, reach: Reach, sending: Sending & { readonly stage: "submitting" }): Promise<boolean> {
    const { id, account } = draft;
    const { emailId, messageId } = sending;
    const find = async (): Promise<string | undefined> =>
      (await fetchSubmissions(reach.client, account.accountId, null)).submissions.find((one) => one.emailId === emailId)?.id;
    let submissionId = await find();
    if (submissionId === undefined) {
      // A request on its way could still arrive. Without the message, it finds
      // nothing to send. Then look again, for one that got there first.
      const look = async (): Promise<Email | undefined> => {
        const [email] = await refetchEmails(reach.client, account.accountId, [emailId], ["id", "keywords", "messageId"]);
        if (email !== undefined && !isMessage(email, messageId)) throw new Another();
        return email;
      };
      // Into Trash, and out of it: from there it could be sent all the same.
      for (let times = 0; times < 2 && (await look())?.keywords?.$draft === true; times += 1) {
        await destroyMessages(reach.client, account.accountId, [emailId]);
      }
      submissionId = await find();
      const left = submissionId === undefined ? await look() : undefined;
      if (left?.keywords?.$draft === true) throw new MailApiError("the message could not be taken away");
      if (left !== undefined) {
        // There is no record, and it is not a draft any more: it may have left.
        await this.refuse(id, "unknownFate");
        return false;
      }
    }
    if (submissionId === undefined) return this.giveBack(id);
    const found = submissionId;
    // Late is not a reason to call back one that the server has: it left in time, and only its answer did not arrive.
    const isLate = this.find(id)?.cameBack === "late";
    await this.keep(id, (one) => ({
      ...(isLate ? without(one, "cameBack") : one),
      sending: { ...(isLate ? {} : common(one.sending ?? sending)), stage: "submitted", messageId, emailId, submissionId: found },
    }));
    return true;
  }

  private async followed(draft: LocalDraft, sending: Sending & { readonly stage: "submitted" }): Promise<boolean> {
    const { id } = draft;
    const { emailId, submissionId, messageId, sendAt } = sending;
    const reach = this.reach(draft);
    const { accountId } = draft.account;
    const own = await ownSubmission(reach.client, accountId, { submissionId, emailId, messageId });
    if (own === undefined) {
      // Neither its outcome is this one's, nor calling it back.
      await this.refuse(id, "unknownFate");
      return false;
    }
    if (sending.stop === true) {
      const { failed } = await cancelSubmission(reach.client, accountId, submissionId);
      if (failed[submissionId] === undefined) return this.returned(draft, reach, { emailId, messageId });
      await this.keep(id, (one) =>
        one.sending === undefined ? one : { ...one, sending: { ...sendingWithoutStop(one.sending) } as Sending },
      );
      this.say({ kind: "tooLate", id });
      return true;
    }
    const { outcome, recipients } = own;
    this.went(id);
    if (sendAt !== undefined && outcome === "waiting" && Date.parse(sendAt) - this.now() > SCHEDULED_MS) {
      // From here on it is the server's, and its list of scheduled ones shows it.
      await this.keep(id, (one) => ({ ...one, sending: { stage: "gone", messageId, emailId } }));
      this.say({ kind: "scheduled", id, sendAt });
      return true;
    }
    switch (outcome) {
      case "waiting": {
        const until = this.state.undoUntil[id] ?? 0;
        const tries = this.tries.get(`ask ${id}`) ?? 0;
        this.tries.set(`ask ${id}`, tries + 1);
        const wait = Math.max(until - this.now(), 0) + (ASK_MS[Math.min(tries, ASK_MS.length - 1)] ?? 60_000);
        this.startTimer(`again ${id}`, wait, () => {
          this.goOn(id);
        });
        return false;
      }
      case "accepted":
        this.tries.delete(`ask ${id}`);
        await this.keep(id, (one) => ({ ...one, sending: { stage: "gone", messageId, emailId } }));
        this.say({ kind: "sent", id });
        return true;
      case "canceled":
        return this.returned(draft, reach, { emailId, messageId });
      case "refused": {
        // The server had filed it with the sent ones. It is not one of them.
        await this.keep(id, (one) => ({ ...one, refile: { emailId, messageId } }));
        await this.adoptCopy(id, { emailId, messageId }, draft.edits);
        const refiled = await this.settle(id, reach).then(
          () => true,
          () => false,
        );
        const bad = recipients.find(({ result }) => result === "refused");
        await this.refuse(id, "notDelivered", bad?.reply);
        if (!refiled) this.later(id, new ApiError("network", "it is still among the sent ones"));
        return false;
      }
      case "unknown":
        await this.refuse(id, "unknownFate");
        return false;
    }
  }

  /** It never left. On the server it is with the sent ones, unless it had a date: it goes back to Drafts. */
  private async returned(draft: LocalDraft, reach: Reach, made: MadeMessage): Promise<false> {
    await this.keep(draft.id, (one) => ({ ...one, refile: made }));
    await this.adoptCopy(draft.id, made, draft.edits);
    await this.giveBack(draft.id);
    await this.settle(draft.id, reach).catch((error: unknown) => {
      this.later(draft.id, error);
    });
    return false;
  }

  /**
   * It is sent, or it will be. What is left of its earlier states would look like
   * something still to be sent, so it stays on the phone until that is gone too.
   */
  private async cleanUp({ id, account, saved }: LocalDraft, sending: Sending & { readonly stage: "gone" }): Promise<void> {
    const { emailId, messageId } = sending;
    if ((this.tries.get(id) ?? 0) < MOST_CLEANINGS) {
      const reach = this.reach({ account });
      const drafts = this.folder(reach, "drafts");
      // A request taken for lost may have made another one.
      const twins = drafts === undefined ? [] : await findByMessageId(reach.client, account.accountId, drafts, messageId);
      await this.keep(id, (one) => {
        const old = [
          ...(one.old ?? []),
          ...(saved === undefined ? [] : [copyOf(saved)]),
          ...twins.map((twin) => ({ emailId: twin.id, messageId, ours: true })),
        ].filter((copy, index, all) => copy.emailId !== emailId && all.findIndex((other) => other.emailId === copy.emailId) === index);
        return { ...without(one, "saved"), old };
      });
      await this.takeAway(id, reach);
    }
    await this.forget(id);
  }
}

/** An extra draft is no reason to ask for ever. */
const MOST_CLEANINGS = 12;

/** Farther than this is a date, and not the time to undo (the server's longest is 30 s). */
const SCHEDULED_MS = 35_000;

const isWaiting = (file: DraftFile): boolean =>
  file.copy !== undefined && file.blobId === undefined && file.problem === undefined;

const copyOf = ({ emailId, messageId, ours }: ServerCopy): ServerCopy => ({ emailId, ours, ...(messageId === undefined ? {} : { messageId }) });

/** One that is not there any more needs no taking away. */
const isRefused = (failed: Readonly<Record<string, SetError>>, emailId: string): boolean =>
  failed[emailId] !== undefined && failed[emailId].type !== "notFound";

/**
 * The type of a file, as a header can carry it (RFC 9110 §8.3.1). Another app
 * said it, and with anything else the file could never go up.
 */
const plainType = (type: string): string =>
  /^[\w!#$&^.+-]{1,127}\/[\w!#$&^.+-]{1,127}$/.test(type) ? type : "application/octet-stream";

/** What goes with it from one stage to the next. */
const common = ({ sendAt, stop, until }: Sending): Pick<Sending, "sendAt" | "stop" | "until"> => ({
  ...(sendAt === undefined ? {} : { sendAt }),
  ...(until === undefined ? {} : { until }),
  ...(stop === undefined ? {} : { stop }),
});

function sendingWithoutStop({ stop: _stop, ...sending }: Sending): Omit<Sending, "stop"> {
  return sending;
}

/** One of its own for each message made. Never one that was used. */
function newMessageId(random: string, { account }: LocalDraft, identity: Identity | undefined): string {
  const domain = identity?.email.split("@")[1] ?? new URL(account.server).hostname;
  return `${random}@${domain}`;
}

/** The draft is not here any more: there is nothing to go on with. */
class Gone extends Error {}
/** What has the id of the message is another one. */
class Another extends Error {}
/** Its account cannot be asked now. Whatever makes that change calls `resume`. */
class Unreachable extends Error {}
