import { ApiError, apiErrorFromThrown } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import { isTemporary, pauseBeforeReopening } from "@muu/core/api/patience";
import { fetchMailboxes, MailApiError } from "@muu/core/mail/api";
import type { Email, Mailbox } from "@muu/core/mail/types";
import { carryOut, gathered, inverseOf, isFolderGone, withoutNames, withWish, type Outcome, type Wish } from "@muu/core/mail/wishes";
import { refetchEmails } from "@muu/core/mail/write";

import { withUntold, type Action, type ActionChange, type ActionRows, type Target, type Untold } from "./actions";
import { StoreError } from "./db";
import type { Timer } from "./limit";
import { secondOf, type MailRows, type Over } from "./mail";
import { folderKey, type MailSync } from "./sync";

/**
 * What the person did to the mail of one account, until its server has it and the copy shows it
 * (docs/specs/L2-mobile-store.md §8).
 *
 * What everything here rests on:
 *
 * - **It is on the disk before anything else.** Then it is on the screen, and then it is sent.
 * - **The copy is never touched.** It has what the server says, and what waits here is painted
 *   over each page that is read. So there is nothing to put back, and nothing to put right after
 *   the app was closed between two databases.
 * - **In the order in which it was done, and one after another.** `asked` is on the disk before
 *   the request: what does not have it never left, and Undo makes it as if it had never been.
 * - **What was answered stays on the screen until a round that began afterwards ends.** Until
 *   then the copy may be from before it.
 */

/** Its server, as it can be asked now. */
export interface Link {
  readonly client: JmapClient;
  readonly accountId: string;
  readonly sync: Pick<MailSync, "hear" | "rounds" | "heardEpoch" | "copyEpoch" | "askEpoch" | "folders" | "ready" | "status">;
  readonly copy: () => Promise<MailRows>;
  /** The folders as the server said them last. */
  readonly mailboxes: () => readonly Mailbox[];
  /** What the server calls the folder of what is snoozed, that has no role. */
  readonly snoozedName: () => string | undefined;
  /** When each snoozed message comes back, by its id. */
  readonly hours: () => Readonly<Record<string, string>>;
}

/** Something that has just gone wrong, by messages. It is in {@link WishesStatus.wrong} too, until the person saw it. */
export interface Report {
  readonly refused: number;
  /** Of the same actions, those that went well. */
  readonly done: number;
  readonly folderGone: boolean;
  readonly unknown: boolean;
  readonly undoing: boolean;
  /** Everything of these actions ({@link Wishes.act}) failed: there is nothing to take back. */
  readonly nothingOf: readonly number[];
}

export interface WishesOptions {
  /** Who does it. What another sign-in left here waits for the person to say it again. */
  readonly signInId: string;
  /** Opens `own.db`, and makes it the first time. */
  readonly rows: () => Promise<ActionRows>;
  /** Whether there is one: whoever only reads has none. */
  readonly exists: () => Promise<boolean>;
  /** What is painted is not the same any more, or {@link Wishes.status}. */
  readonly onChange: () => void;
  readonly onReport: (report: Report) => void;
  readonly now?: (() => number) | undefined;
  readonly timer?: Timer | undefined;
}

export interface WishesStatus {
  /** Messages with something that its server does not have yet, when it could not be sent. */
  readonly waiting: number;
  /** All that its server does not have, in trouble or not: it goes with the account. */
  readonly unsent: number;
  /** Why it was not sent. `network`: it goes by itself when there is one. `server`: it is of a version that does not say exactly what changes, and nothing is sent to it from here. */
  readonly trouble: "network" | "session" | "store" | "busy" | "server" | undefined;
  /** What is not sent without asking, because it is old or another sign-in did it: how many messages, and since when. */
  readonly held: { readonly messages: number; readonly since: number } | undefined;
  /** What did not go well and the person did not see yet, oldest first. */
  readonly wrong: readonly Untold[];
}

interface Done {
  readonly wishes: readonly Wish[];
  readonly before: readonly Email[];
  readonly hours: Readonly<Record<string, string>>;
  readonly targets: ReadonlyMap<string, Target>;
  readonly epoch: string | null;
  /** The row of each wish. */
  readonly seqs: readonly number[];
}

/** The folder of what is snoozed, while nobody knows which one it is: no server gives an id with a space. */
const SNOOZED = " snoozed";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** After so long it is not sent without asking (§8.3). */
const HELD_AFTER = 30 * DAY;
/** Actions whose way back is remembered. The bar offers one, and reading mail is an action too. */
const REMEMBERED = 100;
/** How many times something is asked for to a server that answers that it cannot now. */
const MOST_TRIES = 8;
const NOBODY: ReadonlySet<string> = new Set();
/** Messages of one request. */
const MOST_TOGETHER = 500;

/** Of every account, and of one that closed and opened: an offer to undo never finds the action of another. */
let count = 0;

type Seen = Pick<Target, "id" | "blob" | "second">;
const isSame = (a: Seen, b: Seen): boolean => a.id === b.id || (a.blob !== "" && a.blob === b.blob && a.second === b.second);

/** The server answered, and says that it could not now. */
class Busy extends Error {}
class Closed extends Error {}

const namesOf = (wish: Wish): readonly string[] => (wish.kind === "mute" ? wish.threadIds : wish.ids);
const withNames = (wish: Wish, names: readonly string[]): Wish => (wish.kind === "mute" ? { ...wish, threadIds: names } : { ...wish, ids: names });
/** What its server did not do yet. */
const leftOf = ({ wish, did = [] }: Action): Wish => withoutNames([wish], new Set(did))[0] ?? wish;
/** The same wish, whoever it is about. */
const kindOf = (wish: Wish): string => JSON.stringify(withNames(wish, []));
const foldersOf = (wish: Wish): readonly string[] => (wish.kind === "move" ? [wish.from, wish.to] : wish.kind === "snooze" ? [wish.from] : []);
/** Whether one says again what the other said: where a message is, the same mark, or whether it is muted. */
const isAgain = (a: Wish, b: Wish): boolean =>
  a.kind === "keywords" && b.kind === "keywords" ? Object.keys(a.set).some((keyword) => keyword in b.set) : a.kind === "mute" || b.kind === "mute" ? a.kind === b.kind : a.kind !== "keywords" && b.kind !== "keywords";
const isBusy = (type: string | undefined): boolean => type === undefined || type.startsWith("server") || type === "rateLimit" || type === "stateMismatch";

export class Wishes {
  private actions: readonly Action[] = [];
  private rows: ActionRows | undefined;
  /** What `own.db` had is known. */
  private isRead = false;
  private loading: Promise<void> | undefined;
  private next = 1;
  /** What is written, one after another. */
  private line: Promise<unknown> = Promise.resolve();
  private link: Link | undefined;
  private isFront = false;
  private isClosed = false;
  private readonly done = new Map<number, Done>();
  /** How many rounds there had been when each of these was answered. One more has it. */
  private readonly marks = new Map<number, number>();
  /** Answered too, and of the kind that is never stored: until a round has them. */
  private apart: readonly { readonly wish: Wish; readonly mark: number }[] = [];
  /** What each folder was called, also those that another epoch gave another id: the screen may still have the one of before. */
  private readonly keys = new Map<string, string>();
  /** Ids that another epoch changed. */
  private readonly renamed = new Map<string, string>();
  private untold: readonly Untold[] = [];
  private sending: Promise<void> | undefined;
  private isWanted = false;
  /** From a database that was damaged, on its way to the one in its place. */
  private carried: ActionChange | undefined;
  private until = 0;
  /** In a row: without an answer, and with one that says that it cannot now. A network that is not there says nothing of the server. */
  private readonly tries = { network: 0, busy: 0 };
  /** What the session said to this, since the app came to the screen, and what the rounds knew then. */
  private epoch: { readonly said: string | null; readonly heard: string | null | undefined } | undefined;
  /** What was looked for and is not to be found until the copy has everything. */
  private looked: { readonly seq: number; readonly epoch: string } | undefined;
  private trouble: WishesStatus["trouble"];
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private alarm = 0;

  constructor(private readonly options: WishesOptions) {}

  // -------------------------------------------------------------------------
  // life
  // -------------------------------------------------------------------------

  /** From now on it is sent there. What was on its way goes on by itself. */
  attach(link: Link): void {
    this.link = link;
    this.epoch = undefined;
    // Its rounds are counted from the beginning.
    this.marks.clear();
    this.apart = this.apart.map(({ wish }) => ({ wish, mark: link.sync.rounds }));
    this.until = 0;
    // The folders of the disk, before a round puts those of now in their place.
    void link.sync.ready().then(() => {
      this.noteFolders();
    });
    void this.ready().then(() => {
      void this.heard();
    });
  }

  /** Its server is not one to send this to any more, or not for now. It stays, and it is said. */
  detach(): void {
    this.link = undefined;
    this.stopTimer();
    void this.ready().then(() => {
      this.options.onChange();
    });
  }

  /**
   * `own.db` was closed. `isNew`: there is another in its place, that is empty, because that one
   * was damaged. What waits is known here too, and is written there before anything else.
   */
  reopened(isNew: boolean): void {
    if (isNew && this.isRead) this.carried = { put: this.actions, untold: this.untold };
    this.rows = undefined;
    this.loading = undefined;
    if (this.isClosed) return;
    if (this.carried !== undefined) this.inLine(() => this.open()).catch(() => undefined);
    // Not read yet. There may be something of the one before in it (rescue.ts).
    else if (!this.isRead) void this.ready().then(() => this.heard());
  }

  /** What is on the disk is known. */
  ready(): Promise<void> {
    return this.load().catch(() => undefined);
  }

  setFront(front: boolean): void {
    this.isFront = front;
    // What was heard may be of hours ago.
    if (front) this.epoch = undefined;
    this.until = 0;
    if (front) void this.send();
    else this.stopTimer();
  }

  networkChanged(): void {
    this.until = 0;
    void this.send();
  }

  /** What is on the disk could not be read, and may be by now. */
  phoneAnswers(): void {
    if (this.isClosed) return;
    if (this.trouble === "store") this.until = 0;
    void this.ready().then(() => this.heard());
  }

  /** The rounds said something. Resolves when what the copy has by now is not painted over it any more. */
  async heard(): Promise<void> {
    const { link } = this;
    if (link === undefined || this.isClosed) return;
    this.noteFolders();
    const unmarked = this.actions.filter(({ seq, answered }) => answered !== undefined && !this.marks.has(seq));
    if (unmarked.length > 0) {
      // Of before the app was closed, or of the rounds of another connection.
      for (const { seq } of unmarked) this.marks.set(seq, link.sync.rounds);
      void link.sync.hear();
    }
    // While it looks at everything again, a round only brings what changed since that began.
    const { rounds } = link.sync.status.phase === "checking" ? { rounds: -1 } : link.sync;
    const over = this.actions.filter(({ seq, answered }) => answered !== undefined && rounds > (this.marks.get(seq) ?? Infinity));
    // Once: the rounds say something at each step.
    for (const { seq } of over) this.marks.set(seq, Infinity);
    const left = this.apart.filter(({ mark }) => rounds <= mark);
    const isApartOver = left.length < this.apart.length;
    this.apart = left;
    // It answers again.
    if (this.trouble === "network" && link.sync.status.trouble === undefined) this.until = 0;
    void this.send();
    if (over.length > 0) await this.forget(over.map(({ seq }) => seq));
    else if (isApartOver) this.options.onChange();
  }

  /** Nothing is sent nor written any more. An answer that comes later is of nobody. */
  close(): void {
    this.isClosed = true;
    this.stopTimer();
    this.link = undefined;
    this.actions = [];
    this.done.clear();
  }

  private stopTimer(): void {
    this.alarm += 1;
    clearTimeout(this.timeout);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private load(): Promise<void> {
    return (this.loading ??= (async () => {
      if (await this.options.exists()) await this.open();
    })().then(
      () => {
        if (this.trouble === "store" && this.isRead) this.setTrouble(undefined);
      },
      (error: unknown) => {
        this.loading = undefined;
        // Nobody else would ask for it again. A session that ended does.
        if (!this.isClosed && !(error instanceof StoreError && error.trouble === "closed")) this.wait("store", MINUTE);
        throw error;
      },
    ));
  }

  private async open(): Promise<ActionRows> {
    if (this.rows !== undefined) return this.rows;
    const rows = await this.options.rows();
    if (this.carried !== undefined) {
      // What was read of the file may be older than what is known here.
      const { put = [] } = this.carried;
      const known = new Set(put.map(({ seq }) => seq));
      await rows.change({ ...this.carried, drop: (await rows.all()).flatMap(({ seq }) => (known.has(seq) ? [] : [seq])) });
      this.carried = undefined;
    }
    const [actions, next, unreadable] = [await rows.all(), await rows.next(), await rows.unreadable()];
    let untold = await rows.untold();
    this.stillHere();
    if (unreadable.length > 0) {
      untold = withUntold(untold, { kind: "lost", undoing: false, messages: unreadable.length, at: this.now() });
      await rows.change({ drop: unreadable, untold });
      this.stillHere();
    }
    this.actions = actions;
    // Never one that was used here: an offer to undo names them.
    this.next = Math.max(this.next, next);
    this.untold = untold;
    this.rows = rows;
    this.isRead = true;
    if (actions.length + untold.length > 0) this.options.onChange();
    return rows;
  }

  private stillHere(): void {
    if (this.isClosed) throw new Closed();
  }

  private inLine<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.line.then(work);
    this.line = mine.catch(() => undefined);
    return mine;
  }

  /** On the disk first, and then in what is painted and sent. */
  private async write(change: ActionChange): Promise<void> {
    this.stillHere();
    const rows = await this.open();
    try {
      await rows.change(change);
    } catch (error) {
      // It may be closed by now. The next one asks for it again, and reads what it has.
      if (error instanceof StoreError && this.rows === rows) this.rows = undefined;
      throw error;
    }
    this.stillHere();
    const { put = [], drop = [] } = change;
    const gone = new Set([...drop, ...put.map(({ seq }) => seq)]);
    this.actions = [...this.actions.filter(({ seq }) => !gone.has(seq)), ...put].sort((a, b) => a.seq - b.seq);
    if (change.untold !== undefined) this.untold = change.untold;
    this.options.onChange();
  }

  private forget(seqs: readonly number[]): Promise<void> {
    return this.inLine(() => this.write({ drop: seqs })).catch(() => {
      // They are painted a little longer, over a copy that has them.
      for (const seq of seqs) this.marks.delete(seq);
    });
  }

  // -------------------------------------------------------------------------
  // what the person does
  // -------------------------------------------------------------------------

  /**
   * `stored` resolves when it is on the disk, and rejects if it could not be: then nothing was
   * done. Without a way back, {@link undo} answers undefined.
   */
  act(wishes: readonly Wish[], before: readonly Email[]): { readonly id: number; readonly reversible: boolean; readonly stored: Promise<void> } {
    const id = (count += 1);
    const hours = { ...this.link?.hours() };
    const reversible = inverseOf(wishes, before, this.snoozed() ?? SNOOZED, hours) !== undefined;
    const stored = this.inLine(async () => {
      this.stillHere();
      await this.open();
      const { targets, folders, epoch } = await this.proofOf(wishes, before);
      const actions = wishes.map((wish, n): Action => this.make(this.next + n, wish, targets, folders, epoch, false));
      this.next += actions.length;
      await this.write({ put: actions });
      if (!reversible) return;
      this.done.set(id, { wishes, before, hours, targets, epoch, seqs: actions.map(({ seq }) => seq) });
      this.done.delete(id - REMEMBERED);
    });
    stored.then(
      () => {
        this.sendNow();
      },
      () => undefined,
    );
    return { id, reversible, stored };
  }

  /**
   * As it was before: what never left goes, as if it had never been, and for what may have left
   * another one follows that puts back what the person saw.
   */
  undo(id: number): Promise<void> | undefined {
    // It may be on its way to the disk.
    if (id > count || id <= count - REMEMBERED || this.isClosed) return undefined;
    const undone = this.inLine(async () => {
      const done = this.done.get(id);
      if (done === undefined) throw new StoreError("unknown");
      const never = done.seqs.filter((seq) => this.actions.some((action) => action.seq === seq && action.asked === undefined));
      const left = done.wishes.filter((_wish, n) => !never.includes(done.seqs[n] ?? 0));
      const back = (inverseOf(left, done.before, this.snoozed() ?? SNOOZED, done.hours) ?? []).map((wish) => withNames(wish, namesOf(wish).map((name) => this.nameNow(name))));
      const { epoch } = done;
      // By its id of now, if it was found: it may still be on its way to where this takes it from,
      // and nobody would find it there by its bytes.
      const targets = new Map([...done.targets].map(([name, target]) => [this.nameNow(name), { ...target, id: this.nameNow(target.id) }]));
      const folders = [...targets.values()].flatMap((target) => target.folders);
      const actions = back.map((wish, n) => this.make(this.next + n, wish, targets, this.keysOf([...foldersOf(wish), ...folders]), epoch, true));
      this.next += actions.length;
      await this.write({ drop: never, put: actions });
      this.done.delete(id);
    });
    undone.then(
      () => {
        this.sendNow();
      },
      () => undefined,
    );
    return undone;
  }

  /** No server gives an id twice, so this ends. */
  private nameNow(name: string): string {
    const now = this.renamed.get(name);
    return now === undefined ? name : this.nameNow(now);
  }

  private make(seq: number, wish: Wish, targets: ReadonlyMap<string, Target>, folders: Action["folders"], epoch: string | null, undoes: boolean): Action {
    return { seq, wish, targets: namesOf(wish).flatMap((name) => targets.get(name) ?? []), folders, signIn: this.options.signInId, epoch, made: this.now(), undoes };
  }

  /** What will say, in another epoch, that these are the messages and the folders that the person saw. */
  private async proofOf(wishes: readonly Wish[], before: readonly Email[]): Promise<Pick<Done, "targets" | "epoch"> & Pick<Action, "folders">> {
    const { link } = this;
    // Without a copy there is nothing to compare with, and the ids are of the server that gave the page.
    const known = await Promise.resolve(link?.copy()).then((copy) => copy?.known(before.map(({ id }) => id)), () => undefined);
    let epoch = known === undefined || link?.sync.status.phase === "empty" ? (link?.sync.heardEpoch ?? null) : (link?.sync.copyEpoch ?? null);
    const targets = new Map<string, Target>();
    for (const { id, blobId = "", receivedAt, mailboxIds = {}, threadId = id } of before) {
      const row = known?.get(id);
      const target = { id, blob: blobId === "" ? (row?.blob ?? "") : blobId, second: secondOf(receivedAt), folders: Object.keys(mailboxIds).filter((folder) => mailboxIds[folder] === true), thread: threadId };
      // What is on the screen is from before what is on the phone, or was never there. "Not found"
      // would say nothing of that message: it is looked for.
      if (known !== undefined && (row?.second !== target.second || (row.blob !== "" && row.blob !== target.blob))) epoch = null;
      targets.set(id, target);
      // The newest one speaks for its conversation.
      if (wishes.some((wish) => wish.kind === "mute" && wish.threadIds.includes(threadId))) targets.set(threadId, target);
    }
    return { targets, folders: this.keysOf([...wishes.flatMap(foldersOf), ...[...targets.values()].flatMap(({ folders }) => folders)]), epoch };
  }

  private keysOf(ids: readonly string[]): Readonly<Record<string, string>> {
    this.noteFolders();
    return Object.fromEntries([...new Set(ids)].map((id) => [id, id === SNOOZED ? this.snoozedKey() : (this.keys.get(id) ?? "")]));
  }

  private noteFolders(): void {
    for (const all of [this.link?.mailboxes() ?? [], this.link?.sync.folders ?? []]) for (const folder of all) this.keys.set(folder.id, folderKey(all, folder));
  }

  private snoozedKey(): string {
    return JSON.stringify([this.link?.snoozedName() ?? null, null]);
  }

  private snoozed(): string | undefined {
    const { link } = this;
    const name = link?.snoozedName();
    if (link === undefined || name === undefined) return undefined;
    const known = [...link.sync.folders, ...link.mailboxes()].find((mailbox) => mailbox.role === null && mailbox.name === name)?.id;
    if (known !== undefined) return known;
    // Made by something that was done here, and no round heard of it yet.
    const key = this.snoozedKey();
    return this.actions.flatMap(({ folders }) => Object.entries(folders)).find(([id, one]) => id !== SNOOZED && one === key)?.[0];
  }

  // -------------------------------------------------------------------------
  // what is on the screen
  // -------------------------------------------------------------------------

  private isHeld({ signIn, made, answered }: Action): boolean {
    return answered === undefined && (signIn !== this.options.signInId || this.now() - made >= HELD_AFTER);
  }

  /** What is held, without what was said again after it: when it leaves, it does not win over something newer. */
  private yielding(later: readonly Action[]): { readonly put: readonly Action[]; readonly drop: readonly number[] } {
    const put: Action[] = [];
    const drop: number[] = [];
    for (const held of this.actions.filter((action) => this.isHeld(action))) {
      const { wish, targets } = held;
      const over = later.filter((action) => action.seq > held.seq && isAgain(wish, action.wish)).flatMap((action) => action.targets);
      const isMute = wish.kind === "mute";
      const said = targets.filter((target) => over.some((one) => (isMute ? one.thread === target.thread : isSame(one, target))));
      if (said.length === 0) continue;
      const [left] = withoutNames([wish], new Set(said.flatMap(({ id, thread }) => (isMute ? (thread ?? []) : id))));
      if (left === undefined) drop.push(held.seq);
      else put.push({ ...held, wish: left });
    }
    return { put, drop };
  }

  /** Its hour came and nobody was told: the message is where it was. */
  private isLate({ wish, answered }: Action): boolean {
    return wish.kind === "snooze" && answered === undefined && Date.parse(wish.until) <= this.now();
  }

  private get waiting(): readonly Action[] {
    return this.actions.filter((action) => action.answered === undefined && !this.isHeld(action));
  }

  /** The wish with the folders of now: another epoch may have given them other ids. */
  private asNow(action: Action): Wish {
    const { wish } = action;
    const now = (id: string): string => this.folderNow(action, id);
    if (wish.kind === "move") return { ...wish, from: now(wish.from), to: now(wish.to) };
    return wish.kind === "snooze" ? { ...wish, from: now(wish.from) } : wish;
  }

  private folderNow({ folders }: Action, id: string): string {
    const all = this.link?.sync.folders ?? [];
    if (id === SNOOZED) return this.snoozed() ?? id;
    if (all.length === 0 || all.some((folder) => folder.id === id)) return id;
    const key = folders[id] ?? "";
    return (key === "" ? undefined : all.find((folder) => folderKey(all, folder) === key)?.id) ?? id;
  }

  /** The folder that it was, also when its id names another one now. Undefined: it is not there. */
  private folderIn({ folders }: Action, id: string): string | undefined {
    const all = this.link?.sync.folders ?? [];
    const isIt = (folder: Mailbox): boolean => folderKey(all, folder) === folders[id];
    return (all.find((folder) => folder.id === id && isIt(folder)) ?? all.find(isIt))?.id;
  }

  /** In their order, whatever its server already has of them. */
  private painted(): readonly Wish[] {
    return [...this.actions.filter((action) => !this.isHeld(action) && !this.isLate(action)).map((action) => this.asNow(action)), ...this.apart.map(({ wish }) => wish)];
  }

  /** What to paint over what is read of the copy from now on, or over what a server answers. */
  async over(copy?: MailRows): Promise<Over> {
    await this.ready();
    const said = this.painted();
    const ids = [...new Set(said.flatMap((wish) => (wish.kind === "mute" ? [] : wish.ids)))];
    // After another epoch, a message may be here under another id before anything was sent.
    const names = copy === undefined || ids.length === 0 ? new Map<string, string>() : await this.namesIn(copy, ids);
    const snoozed = this.snoozed() ?? SNOOZED;
    // One may name a message as it was called before, and a later one as it is called now.
    const wishes = names.size === 0 ? said : said.map((wish) => (wish.kind === "mute" ? wish : withNames(wish, wish.ids.map((id) => names.get(id) ?? id))));
    return {
      ids: [...new Set(ids.map((id) => names.get(id) ?? id))],
      paint: (email) => wishes.reduce((one, wish) => withWish(one, wish, snoozed), email),
    };
  }

  private async namesIn(copy: MailRows, ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const known = await copy.known(ids);
    const missing = new Set(ids.filter((id) => !known.has(id)));
    if (missing.size === 0) return new Map();
    const names = new Map<string, string>();
    for (const action of this.actions) {
      const some = action.targets.filter(({ id }) => missing.has(id) && !names.has(id));
      for (const [id, { email }] of await this.sameBytes(copy, action, some, new Set(names.values()))) names.set(id, email.id);
    }
    return names;
  }

  /** The conversations that are muted and the hours of what is snoozed, with what was done here. */
  triage<T extends { readonly muted: readonly string[]; readonly snoozes: Readonly<Record<string, string>> }>(said: T): T {
    const wishes = this.painted().filter(({ kind }) => kind === "mute" || kind === "snooze");
    if (wishes.length === 0) return said;
    const muted = new Set(said.muted);
    const snoozes = { ...said.snoozes };
    for (const wish of wishes) {
      if (wish.kind === "mute") for (const thread of wish.threadIds) if (wish.muted) muted.add(thread); else muted.delete(thread);
      if (wish.kind === "snooze") for (const id of wish.ids) snoozes[id] = wish.until;
    }
    return { ...said, muted: [...muted], snoozes };
  }

  get status(): WishesStatus {
    const held = this.actions.filter((action) => this.isHeld(action));
    const messages = (some: readonly Action[]): number => new Set(some.flatMap((action) => namesOf(leftOf(action)))).size;
    const trouble = this.link === undefined ? "server" : this.trouble;
    return {
      waiting: trouble === undefined ? 0 : messages(this.waiting),
      unsent: messages(this.actions.filter(({ answered }) => answered === undefined)),
      trouble: this.waiting.length === 0 ? undefined : trouble,
      wrong: this.untold,
      held: held.length === 0 ? undefined : { messages: messages(held), since: held.reduce((first, { made }) => Math.min(first, made), Infinity) },
    };
  }

  /** The person says it again: it is of now and of this sign-in, and in its place, before what was done after it. Or lets it go. */
  async settleHeld(isWanted: boolean): Promise<void> {
    await this.inLine(async () => {
      const held = this.actions.filter((action) => this.isHeld(action));
      await this.write(isWanted ? { put: held.map((action) => ({ ...action, signIn: this.options.signInId, made: this.now() })) } : { drop: held.map(({ seq }) => seq) });
    });
    this.sendNow();
  }

  /** The person saw this, as it was then. */
  saw({ kind, undoing, messages, at }: Untold): Promise<void> {
    return this.inLine(() =>
      this.write({
        untold: this.untold.flatMap((one) => {
          if (one.kind !== kind || one.undoing !== undoing || one.at !== at) return one;
          return one.messages > messages ? { ...one, messages: one.messages - messages } : [];
        }),
      }),
    );
  }

  // -------------------------------------------------------------------------
  // what is never stored
  // -------------------------------------------------------------------------

  /**
   * Everything before it was sent. False: it could not be, and what rests on it has to wait. So
   * has to, for these messages, what waits for the person.
   */
  async drained(about: readonly Email[]): Promise<boolean> {
    await this.load();
    const these = about.map(({ id, blobId = "", receivedAt }) => ({ id, blob: blobId, second: secondOf(receivedAt) }));
    if (this.actions.some((action) => this.isHeld(action) && action.targets.some((target) => these.some((one) => isSame(one, target))))) return false;
    this.until = 0;
    await this.line;
    while (this.waiting.length > 0) {
      const before = this.waiting.length;
      await this.send();
      if (this.trouble !== undefined || this.waiting.length === before) return this.waiting.length === 0;
    }
    return true;
  }

  /** What was done is sent now, with the app behind too. True when nothing is left to send. */
  async flush(): Promise<boolean> {
    await this.ready();
    this.until = 0;
    await this.send(true);
    return this.waiting.length === 0;
  }

  /** Whether something that waits is of these messages too. */
  isAbout(messages: readonly Email[]): boolean {
    const these = messages.map(({ id, blobId = "", receivedAt }) => ({ id, blob: blobId, second: secondOf(receivedAt) }));
    return this.actions.some((action) => action.answered === undefined && action.targets.some((target) => these.some((one) => isSame(one, target))));
  }

  get isOver(): boolean {
    return this.isClosed;
  }

  /** Its server did these, that were never stored: on the screen, until the copy has them. */
  sawDone(wishes: readonly Wish[]): void {
    const { link } = this;
    if (link === undefined || wishes.length === 0) return;
    this.apart = [...this.apart, ...wishes.map((wish) => ({ wish, mark: link.sync.rounds }))];
    this.options.onChange();
    void link.sync.hear();
  }

  // -------------------------------------------------------------------------
  // sending (§8.3)
  // -------------------------------------------------------------------------

  /** Somebody has a reason to try: a pause for a network that did not answer ends. */
  private sendNow(): void {
    if (this.trouble === "network" || this.trouble === "store") this.until = 0;
    void this.send(true);
  }

  /** What was done with the app on the screen leaves although it is not on it any more. */
  private send(evenBehind = false): Promise<void> {
    if (!this.isFront && !evenBehind) return Promise.resolve();
    this.isWanted = true;
    return (this.sending ??= this.sendAll().finally(() => {
      this.sending = undefined;
      // Somebody asked for it between its last look and here.
      if (this.isWanted) void this.send(true);
    }));
  }

  private async sendAll(): Promise<void> {
    while (this.isWanted) {
      this.isWanted = false;
      await this.ready();
      while (await this.sendOne());
    }
  }

  /** The next ones. False: there are none, or they have to wait. */
  private async sendOne(): Promise<boolean> {
    const { link } = this;
    const [head] = this.waiting;
    if (this.isClosed || link === undefined || head === undefined || this.until > this.now()) return false;
    let batch: readonly Action[] = [head];
    try {
      // Nothing that changes anything leaves before knowing that it is still the same server.
      const epoch = await this.epochOf(link);
      if (this.isClosed) return false;
      if (epoch === null) {
        this.wait("session", HOUR);
        return false;
      }
      if (this.isLate(head)) {
        const { did = [] } = head;
        await this.inLine(() => this.write(did.length === 0 ? { drop: [head.seq] } : { put: [{ ...head, wish: withNames(head.wish, did), did: undefined, answered: this.now() }] }));
        return true;
      }
      if (head.epoch !== epoch || foldersOf(head.wish).includes(SNOOZED)) {
        if (await this.find(head, link, epoch)) return true;
        this.setTrouble("busy");
        return false;
      }
      batch = this.together(head);
      const isAgain = head.asked !== undefined;
      if (!(await this.markAsked(batch))) return true;
      const [wish = head.wish] = gathered(batch.map(leftOf));
      const outcome = await carryOut(link.client, link.accountId, wish, { again: isAgain });
      if (this.isClosed) return false;
      // What is not there may have got another id, in another epoch that nobody had heard of.
      if ((outcome.gone.length > 0 || isFolderGone(outcome)) && (await this.askEpoch(link)) !== epoch) {
        // The rounds look at everything first, and say so.
        this.setTrouble("busy");
        return false;
      }
      this.tries.network = 0;
      const busy = Object.keys(outcome.refused).filter((name) => isBusy(outcome.refused[name]?.type));
      if (busy.length > 0 && this.tries.busy < MOST_TRIES) {
        // The others are not asked for again: somebody may have moved them back since.
        const refused = Object.fromEntries(Object.entries(outcome.refused).filter(([name]) => !busy.includes(name)));
        await this.conclude(batch, { ...outcome, refused }, link, { later: new Set(busy) });
        throw new Busy();
      }
      await this.conclude(batch, outcome, link);
      this.tries.busy = 0;
      this.setTrouble(undefined);
      return true;
    } catch (thrown) {
      return await this.failed(thrown, batch, link).catch(() => {
        // Not even that could be written: it is asked for again.
        if (!this.isClosed) this.wait("store", MINUTE);
        return false;
      });
    }
  }

  private async epochOf(link: Link): Promise<string | null> {
    const { epoch } = this;
    return epoch === undefined || epoch.heard !== link.sync.heardEpoch ? this.askEpoch(link) : epoch.said;
  }

  private async askEpoch(link: Link): Promise<string | null> {
    try {
      const heard = link.sync.heardEpoch;
      const said = await link.sync.askEpoch();
      this.epoch = { said, heard };
      return said;
    } catch (thrown) {
      // The rounds stop with the app behind: it is asked when it is back.
      throw thrown instanceof ApiError ? thrown : new ApiError("network", "nobody answered");
    }
  }

  /** The same thing about other messages goes in the same request, if nothing was done in between. */
  private together(head: Action): readonly Action[] {
    const batch: Action[] = [];
    let size = 0;
    const kind = kindOf(head.wish);
    for (const action of this.waiting) {
      const { length } = namesOf(leftOf(action));
      const isAlike = kindOf(action.wish) === kind && action.epoch === head.epoch && (action.asked === undefined) === (head.asked === undefined) && !this.isLate(action);
      if (!isAlike || (batch.length > 0 && size + length > MOST_TOGETHER)) break;
      batch.push(action);
      size += length;
    }
    return batch;
  }

  /** A request may leave from now on. False: one of them was taken back before. */
  private markAsked(batch: readonly Action[]): Promise<boolean> {
    return this.inLine(async () => {
      if (batch.some((action) => !this.actions.includes(action))) return false;
      const asked = this.now();
      const put = batch.filter((action) => action.asked === undefined).map((action) => ({ ...action, asked }));
      // Only now: what is taken back before it leaves takes nothing with it.
      const held = this.yielding(batch);
      if (put.length + held.put.length + held.drop.length > 0) await this.write({ put: [...held.put, ...put], drop: held.drop });
      return true;
    });
  }

  private async conclude(batch: readonly Action[], { refused, elsewhere, gone }: Pick<Outcome, "refused" | "elsewhere" | "gone">, link: Link, { isUnknown = false, later = NOBODY }: { readonly isUnknown?: boolean; readonly later?: ReadonlySet<string> } = {}): Promise<void> {
    const no = Object.keys(refused);
    const not = new Set([...no, ...elsewhere, ...gone]);
    const nothingOf: number[] = [];
    const asked = batch.reduce((sum, action) => sum + namesOf(leftOf(action)).length, 0);
    let report: Report | undefined;
    let isWrong = false;
    const seqs = new Set(batch.map(({ seq }) => seq));
    await this.inLine(async () => {
      const put: Action[] = [];
      const drop: number[] = [];
      let done = 0;
      for (const action of this.actions.filter(({ seq }) => seqs.has(seq))) {
        const { did = [] } = action;
        const [wish] = isUnknown ? (did.length === 0 ? [] : [withNames(action.wish, did)]) : withoutNames([action.wish], not);
        const names = wish === undefined ? [] : namesOf(wish);
        const now = names.filter((name) => !later.has(name));
        done += now.length - did.length;
        if (wish !== undefined) put.push(now.length < names.length ? { ...action, wish, did: now } : { ...action, wish, did: undefined, answered: this.now() });
        else {
          drop.push(action.seq);
          for (const [id, { seqs: mine }] of this.done) if (mine.includes(action.seq)) nothingOf.push(id);
        }
      }
      report = { refused: no.length, done: isUnknown ? 0 : done, folderGone: isFolderGone({ refused }), unknown: isUnknown, undoing: batch.some(({ undoes }) => undoes), nothingOf };
      const bad = isUnknown ? asked : no.length;
      const kind = isUnknown ? "unknown" : report.folderGone ? "folderGone" : "refused";
      const at = batch.reduce((first, { made }) => Math.min(first, made), Infinity);
      // Before the round that it asks for. The connection may be another one by now.
      const sync = this.link?.sync ?? link.sync;
      for (const { seq, answered } of put) if (answered !== undefined) this.marks.set(seq, sync.rounds);
      await this.write({ put, drop, ...(bad === 0 ? {} : { untold: withUntold(this.untold, { kind, undoing: report.undoing, messages: bad, at }) }) });
      isWrong = bad > 0;
      void sync.hear();
    });
    if (isWrong && report !== undefined) this.options.onReport(report);
  }

  /** True: go on with the next one. */
  private async failed(thrown: unknown, batch: readonly Action[], link: Link): Promise<boolean> {
    if (this.isClosed || thrown instanceof Closed) return false;
    if (thrown instanceof StoreError) {
      this.wait("store", MINUTE);
      return false;
    }
    if (thrown instanceof Busy || thrown instanceof MailApiError) {
      const type = thrown instanceof Busy ? undefined : thrown.methodError?.type;
      const names = batch.flatMap((action) => namesOf(leftOf(action)));
      if (type === "accountNotFound") {
        this.wait("session", HOUR);
        return false;
      }
      this.tries.network = 0;
      if (isBusy(type) && this.tries.busy < MOST_TRIES) {
        this.wait("busy", this.pause("busy", new ApiError("server-error", "it could not now")));
        return false;
      }
      this.tries.busy = 0;
      // Refused whole, as by an account that cannot write. Or nobody knows, and it is not asked for ever.
      if (isBusy(type)) await this.conclude(batch, { refused: {}, elsewhere: [], gone: [] }, link, { isUnknown: true });
      else await this.conclude(batch, { refused: Object.fromEntries(names.map((name) => [name, { type: type ?? "refused" }])), elsewhere: [], gone: [] }, link);
      return true;
    }
    // Text that is no JSON is the page of a Wi-Fi that wants somebody to sign in, and not the server.
    const error = thrown instanceof SyntaxError ? new ApiError("network", "no answer") : apiErrorFromThrown(thrown);
    if (isTemporary(error) || error.kind === "aborted") this.wait("network", this.pause("network", error));
    else if (error.kind === "jmap" || error.kind === "unknown") return this.failed(new Busy(), batch, link);
    else this.wait("session", HOUR);
    return false;
  }

  private pause(why: "network" | "busy", error: ApiError): number {
    this.tries[why] += 1;
    return pauseBeforeReopening(error, this.tries[why] - 1);
  }

  private setTrouble(trouble: WishesStatus["trouble"]): void {
    if (this.trouble === trouble) return;
    this.trouble = trouble;
    this.options.onChange();
  }

  private wait(trouble: WishesStatus["trouble"], ms: number): void {
    this.until = this.now() + ms;
    this.setTrouble(trouble);
    this.stopTimer();
    if (!this.isFront) return;
    const { alarm } = this;
    const work = (): void => {
      if (alarm !== this.alarm) return;
      this.until = 0;
      void this.send();
    };
    if (this.options.timer === undefined) this.timeout = setTimeout(work, ms);
    else this.options.timer(work, ms);
  }

  // -------------------------------------------------------------------------
  // another epoch (§7.5)
  // -------------------------------------------------------------------------

  /**
   * Finds the messages and the folders of an action in the epoch of now. By the id that they had,
   * if it still names the same; if not, by their bytes in the folder where they were. What is not
   * found is let go, and said: it is never done to anything else. False: it cannot be known yet.
   */
  private async find(action: Action, link: Link, epoch: string): Promise<boolean> {
    const { wish } = action;
    // The phone may have closed the copy to make room, and with the app behind nobody else opens it.
    if (action.epoch !== epoch) await link.sync.ready();
    // While the copy has ids of before, nobody knows what they are now.
    if (action.epoch !== epoch && link.sync.copyEpoch !== epoch) return false;
    // It was asked for already, and the rounds say something at each step.
    if (link.sync.status.phase !== "equal" && this.looked?.seq === action.seq && this.looked.epoch === epoch) return false;
    const folders = await this.foldersNow(action, link, epoch);
    if (folders === undefined && link.snoozedName() === undefined) {
      // It may be there, and nobody knows where.
      await this.conclude([action], { refused: {}, elsewhere: [], gone: [] }, link, { isUnknown: true });
      return true;
    }
    if (folders === undefined) {
      // Never made: nothing went there, and there is nothing to bring back.
      await this.inLine(() => this.write({ drop: [action.seq] }));
      return true;
    }
    const to = (id: string): string => folders.get(id) ?? id;
    if (foldersOf(wish).some((id) => !folders.has(id))) {
      await this.conclude([action], { refused: Object.fromEntries(namesOf(leftOf(action)).map((name) => [name, { type: "notFound" }])), elsewhere: [], gone: [] }, link);
      return true;
    }
    const moved: Wish = wish.kind === "move" ? { ...wish, from: to(wish.from), to: to(wish.to) } : wish.kind === "snooze" ? { ...wish, from: to(wish.from) } : wish;
    const keys = Object.fromEntries(Object.entries(action.folders).map(([id, key]) => [to(id), key]));
    const here = { ...action, wish: moved, folders: keys, targets: action.targets.map((target) => ({ ...target, folders: target.folders.map(to) })) };
    if (action.epoch === epoch) {
      await this.inLine(() => this.replace([[action, here]]));
      return true;
    }
    const found = await this.targetsNow(here, link);
    if (found === undefined) {
      this.looked = { seq: action.seq, epoch };
      return false;
    }
    const nameNow = (name: string): string | undefined => {
      if (wish.kind !== "mute") return found.get(name)?.id;
      const target = action.targets.find(({ thread }) => thread === name);
      return target === undefined ? undefined : found.get(target.id)?.thread;
    };
    const { did = [] } = action;
    // What was done already is not lost, wherever it is by now.
    const names = namesOf(wish).filter((name) => !did.includes(name) || nameNow(name) !== undefined);
    const lost = names.filter((name) => nameNow(name) === undefined);
    const ids = new Map([...found].map(([id, target]) => [id, target.id]));
    const threads = new Map(action.targets.flatMap(({ id, thread }): [string, string][] => (thread === undefined ? [] : [[thread, found.get(id)?.thread ?? thread]])));
    for (const [before, now] of [...ids, ...threads]) {
      if (before === now) continue;
      this.renamed.set(before, now);
      // Back to one that it had, with two servers behind one name.
      this.renamed.delete(now);
    }
    const next: Action = { ...here, wish: withNames(moved, names.flatMap((name) => nameNow(name) ?? [])), did: did.flatMap((name) => nameNow(name) ?? []), targets: [...found.values()], epoch };
    await this.inLine(() => {
      const others = this.actions.filter((other) => other.seq !== action.seq).flatMap((other): [Action, Action][] => {
        const mine = renamedAction(other, ids, threads);
        return mine === other ? [] : [[other, mine]];
      });
      const isLeft = this.actions.includes(action);
      const untold = lost.length === 0 || !isLeft ? {} : { untold: withUntold(this.untold, { kind: "lost", undoing: action.undoes, messages: lost.length, at: action.made }) };
      return names.length > lost.length ? this.replace([[action, next], ...others], untold) : this.replace(others, { ...untold, drop: [action.seq] });
    });
    if (lost.length > 0) this.options.onReport({ refused: lost.length, done: names.length - lost.length, folderGone: false, unknown: false, undoing: action.undoes, nothingOf: [] });
    return true;
  }

  /** Those that are still as they were when they were looked for. */
  private async replace(pairs: readonly (readonly [Action, Action])[], more: ActionChange = {}): Promise<void> {
    await this.write({ ...more, put: pairs.filter(([before]) => this.actions.includes(before)).map(([, now]) => now) });
  }

  /** Its folders of now, by the ids of before. Undefined: the one of what is snoozed is not there. */
  private async foldersNow({ wish, folders, epoch: from }: Action, link: Link, epoch: string): Promise<ReadonlyMap<string, string> | undefined> {
    const all = link.sync.folders;
    const now = new Map<string, string>();
    for (const [id, key] of Object.entries(folders)) {
      const same = all.find((folder) => folder.id === id);
      if (id === SNOOZED) {
        // Only where one of these was, and not where it goes or comes from.
        if (!foldersOf(wish).includes(id)) continue;
        const name = link.snoozedName();
        const made = this.snoozed() ?? (await fetchMailboxes(link.client, link.accountId)).find((folder) => folder.role === null && folder.name === name)?.id;
        if (made === undefined) return undefined;
        now.set(id, made);
      } else if (from === epoch || (same !== undefined && folderKey(all, same) === key)) now.set(id, id);
      else {
        const other = key === "" ? undefined : all.find((folder) => folderKey(all, folder) === key);
        if (other !== undefined) now.set(id, other.id);
      }
    }
    return now;
  }

  /** The messages of now, by the ids of before. Undefined: the copy does not have everything yet, and one is missing. */
  private async targetsNow(action: Action, link: Link): Promise<ReadonlyMap<string, Target> | undefined> {
    const copy = await link.copy();
    const found = new Map<string, Target>();
    const isIt = (target: Target, blob: string, second: number): boolean => second === target.second && (blob === "" || target.blob === "" || blob === target.blob);
    const known = await copy.known(action.targets.map(({ id }) => id));
    for (const target of action.targets) {
      const row = known.get(target.id);
      if (row !== undefined && isIt(target, row.blob, row.second)) found.set(target.id, { ...target, thread: row.thread });
    }
    const missing = action.targets.filter(({ id }) => !found.has(id));
    if (missing.length === 0) return found;
    for (let at = 0; at < missing.length; at += MOST_TOGETHER) {
      const some = missing.slice(at, at + MOST_TOGETHER);
      const said = await refetchEmails(link.client, link.accountId, some.map(({ id }) => id), ["id", "blobId", "threadId", "receivedAt"]);
      for (const email of said) {
        const target = some.find(({ id }) => id === email.id);
        if (target !== undefined && isIt(target, email.blobId ?? "", secondOf(email.receivedAt))) found.set(email.id, { ...target, thread: email.threadId ?? email.id });
      }
    }
    const left = missing.filter(({ id }) => !found.has(id));
    if (left.length === 0) return found;
    if (link.sync.status.phase !== "equal") return undefined;
    const taken = new Set([...found.values()].map(({ id }) => id));
    for (const [id, { target, email }] of await this.sameBytes(copy, action, left, taken)) found.set(id, { ...target, id: email.id, thread: email.threadId ?? email.id });
    return found;
  }

  /** Messages with the same bytes and the same date, in the folder where each one was. */
  private async sameBytes(copy: MailRows, action: Action, targets: readonly Target[], taken: ReadonlySet<string>): Promise<ReadonlyMap<string, { readonly target: Target; readonly email: Email }>> {
    const found = new Map<string, { readonly target: Target; readonly email: Email }>();
    const used = new Set(taken);
    const wish = this.asNow(action);
    const all = await copy.byBlob(targets.flatMap(({ blob }) => (blob === "" ? [] : [blob])));
    for (const target of targets) {
      const same = (all.get(target.blob) ?? []).map(({ email }) => email).filter((email) => secondOf(email.receivedAt) === target.second && !used.has(email.id));
      const folders = wish.kind === "move" || wish.kind === "snooze" ? [wish.from] : target.folders.flatMap((id) => this.folderIn(action, id) ?? []);
      const email = same.find(({ mailboxIds = {} }) => folders.some((folder) => mailboxIds[folder] === true));
      if (email === undefined) continue;
      used.add(email.id);
      found.set(target.id, { target, email });
    }
    return found;
  }
}

function renamedAction(action: Action, ids: ReadonlyMap<string, string>, threads: ReadonlyMap<string, string>): Action {
  const { wish, targets, did = [] } = action;
  const names = wish.kind === "mute" ? threads : ids;
  const mine = namesOf(wish).map((name) => names.get(name) ?? name);
  const those = targets.map((target) => ({ ...target, id: ids.get(target.id) ?? target.id, ...(target.thread === undefined ? {} : { thread: threads.get(target.thread) ?? target.thread }) }));
  const isSame = mine.every((name, n) => name === namesOf(wish)[n]) && those.every(({ id }, n) => id === targets[n]?.id);
  return isSame ? action : { ...action, wish: withNames(wish, mine), did: did.map((name) => names.get(name) ?? name), targets: those };
}
