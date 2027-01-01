import { ApiError, apiErrorFromThrown, type ApiErrorKind } from "@muu/core/api/errors";
import { backRef, VENDOR_NS, type JmapInvocation, type JmapResponse, type JmapSession } from "@muu/core/api/jmap";
import { isTemporary, pauseBeforeReopening } from "@muu/core/api/patience";
import { LIST_PROPERTIES, type Email, type Mailbox } from "@muu/core/mail/types";

import { Bodies, bodiesCall, type Conditions } from "./bodies";
import { StoreError } from "./db";
import { within, type Timer } from "./limit";
import { isSame, secondOf, threadOf, type Light, type MailRows, type Walk } from "./mail";

/**
 * Keeps the copy of one account equal to its server (docs/specs/L2-mobile-store.md §7).
 *
 * What everything here rests on: **one thing at a time**. What was asked is written before
 * anything else is asked, so whatever is on the phone is as new as the state it follows from,
 * and what changed in between is heard with the next round. That is why nothing else may
 * write in `mail.db`: a page that somebody asked for before a round and wrote after it would
 * bring back what the round took away, and nobody would be told again.
 *
 * And: **a conversation is whole or it is not here.** No transaction cuts one in two.
 */

/** The epoch of a server that keeps docs/specs/L2-exact-changes.md. Null: it does not say that it does. */
export function epochOf({ capabilities }: Pick<JmapSession, "capabilities">): string | null {
  const { epoch } = (capabilities[CAP_SYNC] ?? {}) as { readonly epoch?: unknown };
  return typeof epoch === "string" && epoch !== "" ? epoch : null;
}

/** A Muu of before it, that should be updated. Of another server there is nothing to say. */
export const isOldMuu = (session: Pick<JmapSession, "capabilities">): boolean =>
  epochOf(session) === null && Object.keys(session.capabilities).some((name) => name.startsWith(VENDOR_NS));

/** What this needs of the client of @muu/core. */
export interface Server {
  call(calls: readonly JmapInvocation[], signal: AbortSignal): Promise<JmapResponse>;
  session(signal: AbortSignal): Promise<JmapSession>;
}

export interface SyncOptions {
  readonly accountId: string;
  readonly server: Server;
  /** The copy, open. Rejects while it cannot be used. */
  readonly copy: () => Promise<MailRows>;
  /** Data that costs money, or that nobody knows whether it does (§7.8). */
  readonly isMetered?: () => boolean;
  /** Nothing is kept of a server without the contract: what was done with ids of days ago has to be checked first, and nobody does it yet (§7.1). */
  readonly onlyExact?: boolean;
  /** Messages of one folder that are kept. Past them, the list asks the server. */
  readonly most?: number;
  /** A phone with little memory: less in each transaction (§10.1). */
  readonly small?: boolean;
  /** Something may have changed on the phone, or in {@link MailSync.status}. */
  readonly onChange?: () => void;
  /** Sign-ins and accounts share it: how many requests go at once (§7.8). */
  readonly gate?: Gate;
  /** How the phone is, to bring the text of messages before somebody opens them. Without it, none is. */
  readonly conditions?: () => Promise<Conditions>;
  /** Puts in order the files that messages bring. */
  readonly tidyFiles?: () => Promise<void>;
  readonly now?: () => number;
  readonly timer?: Timer;
}

export interface SyncStatus {
  /** `empty`: nothing yet. `filling`: it downloads what is missing. `checking`: it lost the thread, and looks at everything again. */
  readonly phase: "empty" | "filling" | "checking" | "equal";
  /** When it last heard everything there was to hear. */
  readonly lastSync: number | undefined;
  /** The rest waits for a connection that is not metered, or for {@link MailSync.downloadNow}. */
  readonly waitsForWifi: boolean;
  /** The server is a Muu that cannot tell exactly what changed: it should be updated (§7.1). */
  readonly oldServer: boolean;
  readonly trouble: SyncTrouble | undefined;
}
/**
 * `answers`: what the server says makes no sense. `resting`: it made the phone look at everything
 * too many times. `full`: there is no room. `failing`: the copy was damaged again and again.
 */
export type SyncTrouble = "network" | "session" | "answers" | "resting" | "store" | "full" | "failing" | "oldServer";

/** What there is to read of some messages. Those that are not in `texts` could not be had, and `error` says why. */
export interface Texts {
  readonly texts: ReadonlyMap<string, Email>;
  readonly error?: ApiErrorKind;
}

/** The capability with which a server promises docs/specs/L2-exact-changes.md. */
export const CAP_SYNC = `${VENDOR_NS}sync`;

const LIGHT_PROPERTIES = ["id", "blobId", "mailboxIds", "keywords", "threadId", "receivedAt"];
const HEADERS = [...LIST_PROPERTIES, "blobId"];

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

export const WINDOW_DAYS = 90;
/** The most of the Inbox that is kept, and the farthest a server lets anybody walk. */
const MOST = 100_000;
const FIRST_PAGE = 50;
/** What a query of this server gives at most, whatever it is asked for. */
const PAGE = 200;
const MOST_IN_GET = 500;
/** Of the last page, asked for again to see that the positions did not move. */
const OVERLAP = 20;
const MOST_SLIPS = 5;
const MOST_RENEWALS = 3;
/** Pages of one round: more changes than the messages that are kept. */
const MOST_PAGES = 250;
/** Pages in a row that say that there is more and bring nothing. */
const MOST_EMPTY = 5;
/** Pages of the walk of one folder. An honest one of {@link MOST} takes a quarter of them. */
const MOST_WALKED = 2_000;
/** A server that lets ask for fewer at a time would make a request for each message. */
const LEAST_IN_GET = 50;
const MONTH = 30 * DAY;
/** Between letting go of something on a full disk and trying again. */
const ROOM_PAUSE = 5 * SECOND;
const MOST_METERED = 5_000;
/** Messages in one transaction. With 100, the smallest phone stopped for up to 143 ms. */
const BATCH = 50;
const SMALL_BATCH = 25;
/** An old server forgets to tell what a transaction of up to this long changed. */
const OVERLAP_MS = 2 * MINUTE;
const CURSOR_EVERY_MS = 10 * SECOND;
/** What somebody who opens a message waits, at most, for the server to say how it cleans today. */
export const POLICY_WAIT_MS = 3 * SECOND;

// ---------------------------------------------------------------------------
// what is remembered, next to the mail and in the same transactions
// ---------------------------------------------------------------------------

/** How far the walk of a folder got. */
interface Progress {
  /** Everything received at this second or later is here; null: everything. */
  readonly from?: number | null;
  /** Where the next page begins. Without it, at the top. */
  readonly at?: { readonly before?: number; readonly position: number; readonly tail: readonly string[] };
  readonly slips?: number;
  readonly pages?: number;
  /** A page had something that is not kept. */
  readonly partial?: true;
  /** There is more on the server than what anybody can walk, or than what is kept. */
  readonly cut?: true;
}

const TOP: NonNullable<Progress["at"]> = { position: 0, tail: [] };
const startOf = ({ position, tail }: NonNullable<Progress["at"]>): number => Math.max(position - tail.length, 0);

interface State {
  /** Null: a server that does not say it. */
  readonly epoch: string | null;
  /** Newest last. An exact server needs one. */
  readonly cursors: readonly { readonly state: string; readonly at: number }[];
  /** The number of the last reconciliation, and whether it is under way. */
  readonly pass: number;
  readonly checking: boolean;
  /** Ids mean nothing until they are seen again. */
  readonly renewed: boolean;
  readonly walks: Readonly<Record<string, Progress>>;
  /** When the last reconciliations began. */
  readonly passes: readonly number[];
  readonly checkedAt: number;
  readonly trimmedAt: number;
  readonly lastSync?: number;
  /** Messages asked for with data that costs money, and since when they are counted: looking at everything again does not begin the count again. */
  readonly metered: number;
  readonly meteredAt: number;
}
const KEY = "sync";

/** A server that does not keep its word: nothing of the answer is used. */
class Unsound extends Error {}
/** The session says another epoch, or is not the one that the answer was given under. */
class Renewed extends Error {}
/** Too many reconciliations already. */
class Resting extends Error {
  constructor(readonly until: number) {
    super("resting");
  }
}
class Stopped extends Error {}
class OldServer extends Error {}

/** Lets so many through at once. */
export class Gate {
  private readonly waiting: (() => void)[] = [];
  constructor(private free = 2) {}
  async pass<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) this.free += 1;
      else next();
    }
  }
}

type Kind = "round" | "fill";
interface Heard {
  /** With every property of the list. */
  readonly full: readonly Email[];
  readonly light: readonly Light[];
  readonly gone: readonly string[];
  /** The conversations of all of them, as they are now. */
  readonly threads: ReadonlyMap<string, readonly string[]>;
}

export class MailSync {
  private front = false;
  private closed = false;
  /** Nothing of it is in memory, until somebody asks. */
  private asleep = false;
  private running = false;
  private wanted = false;
  private again = false;
  /** How many times it heard everything there was. */
  rounds = 0;
  private waiters: ((equal: boolean) => void)[] = [];
  private abort = new AbortController();
  private loading: Promise<void> | undefined;
  private rows: MailRows | undefined;
  private state: State | undefined;
  private mailboxes: readonly Mailbox[] = [];
  /** What the session said last. Undefined: it was not asked since the app started. */
  private session: { readonly heard: string; readonly epoch: string | null; readonly inGet: number; readonly policy: string } | undefined;
  /** Not before this, after so many failures in a row. */
  private until: Record<Kind, number> = { round: 0, fill: 0 };
  private tries: Record<Kind, number> = { round: 0, fill: 0 };
  private failing: Kind | undefined;
  private isOldMuu = false;
  private renewals = 0;
  private empty = 0;
  private alarm = 0;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private trouble: SyncTrouble | undefined;
  private evenIfMetered = false;
  private isWaiting = false;
  /** What was asked for before its turn ({@link askEarly}). */
  private early: { readonly question: string; readonly sent: Promise<JmapResponse> } | undefined;
  /** The last step was of the index: the next one is of something else. */
  private wordsWent = false;
  /** The last step was of the text of the newest messages. */
  private textsWent = false;
  /** Folders that did not have as many as the server says, the last time that they were counted. */
  private odd: ReadonlySet<string> = new Set();

  private readonly bodies: Bodies;
  /** Who waits to know what the session says. */
  private hearers: (() => void)[] = [];
  /** Since the app came to the front, the server answered, or nobody can expect it to. */
  private isTold = false;
  /** The server said no to the session, or that it is not one to keep mail of, and has not said yes since. A network that fails later does not change it. */
  private isRefused = false;
  private readonly renewed = new Set<() => void>();

  constructor(private readonly options: SyncOptions) {
    this.bodies = new Bodies({
      conditions: options.conditions,
      small: options.small === true,
      isMetered: () => !this.evenIfMetered && options.isMetered?.() === true,
      now: () => this.now(),
      get: async (some) => {
        const ids = some.map(({ id }) => id);
        return (await this.ask([bodiesCall(options.accountId, ids, "b")])).emails("b", ids).list;
      },
      isAboutThem: (error) => error instanceof Unsound || (error instanceof ApiError && (error.kind === "server-error" || error.kind === "jmap" || error.kind === "unknown")),
      tidyFiles: options.tidyFiles,
    });
  }

  // -------------------------------------------------------------------------
  // when (§7.3)
  // -------------------------------------------------------------------------

  /** The app is on the screen, or not any more. Behind it there is nothing: neither requests nor timers. */
  setFront(front: boolean): void {
    if (front === this.front || this.closed) return;
    this.front = front;
    if (front) {
      this.abort = new AbortController();
      this.isTold = false;
      void this.hear();
    } else {
      this.alarm += 1;
      clearTimeout(this.timeout);
      this.cut();
      this.tellHearers();
    }
  }

  /** Somebody is moving a list, or not any more. */
  setScrolling(scrolling: boolean): void {
    this.bodies.setScrolling(scrolling);
    if (!scrolling) void this.run();
  }

  /** The server has news, or the person asks. True when the phone heard everything after this was called. */
  hear(): Promise<boolean> {
    this.wanted = true;
    this.asleep = false;
    if (!this.front || this.closed) return Promise.resolve(false);
    // A pause for a network that did not answer ends when somebody has a reason to try.
    if (this.trouble === "network" || this.trouble === "session" || this.trouble === "store" || this.trouble === "failing") this.until = { round: 0, fill: 0 };
    const heard = new Promise<boolean>((resolve) => this.waiters.push(resolve));
    void this.run();
    return heard;
  }

  /** What is on the disk is known, and {@link covered} can answer for it. No server is asked. */
  ready(): Promise<void> {
    this.asleep = false;
    return this.load().catch(() => undefined);
  }

  /** The phone asks for memory, and nobody looks at this account. {@link hear} and {@link ready} wake it. */
  sleep(): void {
    this.asleep = true;
    this.wanted = true;
    this.cut();
    this.abort = new AbortController();
    this.loading = undefined;
    this.rows = undefined;
    this.state = undefined;
    this.tellHearers();
  }

  /** The folders as the phone has them. */
  get folders(): readonly Mailbox[] {
    return this.mailboxes;
  }

  /** What the session said of the epoch, since the app started. Undefined: nobody asked it yet. Null: it promises nothing. */
  get heardEpoch(): string | null | undefined {
    return this.session?.epoch;
  }

  /**
   * The epoch under which every id of the copy is true. Undefined: some are from before another
   * one, and not looked at yet, or there is no copy.
   */
  get copyEpoch(): string | null | undefined {
    const { state } = this;
    return state === undefined || (state.checking && state.renewed) ? undefined : state.epoch;
  }

  /**
   * Asks the session which is its epoch now. Rejects when nobody answers. What the rounds know
   * does not change with it: one that is under way was asked in the epoch of before, and has to
   * find out by itself that there is another.
   */
  async askEpoch(): Promise<string | null> {
    // Not cut with the rounds: what was done with the app on the screen leaves although it is not on it any more.
    const epoch = epochOf(await this.gated(() => this.options.server.session(new AbortController().signal)));
    if (this.closed) throw new Stopped();
    if (this.session !== undefined && this.session.epoch !== epoch) void this.hear();
    return epoch;
  }

  /** What was waiting for a connection without a limit. */
  downloadNow(): void {
    this.evenIfMetered = true;
    this.bodies.news();
    void this.run();
  }

  /** The kind of network changed. A pause for one that did not answer is over. */
  networkChanged(): void {
    if (this.trouble === "network") this.until = { round: 0, fill: 0 };
    this.bodies.news();
    void this.run();
  }

  close(): void {
    this.setFront(false);
    this.closed = true;
  }

  get status(): SyncStatus {
    const { state } = this;
    return {
      phase: state === undefined ? "empty" : state.checking ? "checking" : this.nextWalk(state) === undefined ? "equal" : "filling",
      lastSync: state?.lastSync,
      waitsForWifi: this.isWaiting,
      oldServer: this.isOldMuu,
      trouble: this.trouble,
    };
  }

  /**
   * Everything of a walk received at this second or later is on the phone; null: everything.
   * Undefined: nobody knows, and the server is asked. It is so while it looks at everything again.
   */
  covered(walk: Walk): number | null | undefined {
    const { state } = this;
    if (state === undefined || state.checking || this.closed) return undefined;
    // Without a network this is the best there is. With anything else, it may not be what the server has.
    if (this.trouble !== undefined && this.trouble !== "network" && this.failing === "round") return undefined;
    const fromOf = (id: string): number | null | undefined => {
      const { from } = state.walks[id] ?? {};
      // An old server may sort by another date than the one it answers (SV-7): only a folder seen to its end is all here.
      return from !== null && state.epoch === null ? undefined : from;
    };
    if (walk.kind === "folder") return fromOf(walk.mailboxId);
    if (walk.kind === "keyword" && walk.mailboxId !== undefined) return fromOf(walk.mailboxId);
    let worst: number | null = null;
    for (const { id } of this.mailboxes) {
      if (walk.hidden.includes(id)) continue;
      const from = fromOf(id);
      if (from === undefined) return undefined;
      if (from !== null) worst = Math.max(worst ?? 0, from);
    }
    return worst;
  }

  // -------------------------------------------------------------------------
  // what is inside of a message (§9)
  // -------------------------------------------------------------------------

  /** Nothing of what is on the phone is to be given: its server says so, or this ended. */
  get isShut(): boolean {
    return this.closed || this.isRefused;
  }

  /** The last time that its server was asked, nobody answered. */
  get isAlone(): boolean {
    return this.trouble === "network";
  }

  /** Told when what was read is of a policy that the server does not have any more, and should be read again. */
  onRenewed(listener: () => void): () => void {
    this.renewed.add(listener);
    return () => this.renewed.delete(listener);
  }

  /** It cannot follow its server for now, and not because of the network: whoever has news asks the server itself. */
  get isStuck(): boolean {
    return this.trouble !== undefined && this.trouble !== "network" && this.trouble !== "session";
  }

  /** Whether a conversation of the phone is what there is, as far as anybody can know now. */
  get isSound(): boolean {
    const { state } = this;
    if (state === undefined || state.checking || state.renewed || this.isShut) return false;
    return this.trouble === "network" || (this.trouble === undefined && this.session !== undefined && !this.wanted);
  }

  /**
   * These messages with their text, from the phone, or from the server, and then it stays. It
   * is as the server gave it: **whoever shows it cleans it first**. Never rejects.
   */
  async read(messages: readonly Email[]): Promise<Texts> {
    const texts = new Map(await this.kept(messages));
    const { rows } = this;
    const now = Math.floor(this.now() / SECOND);
    const missing = new Map(messages.filter(({ id }) => !texts.has(id)).map((message) => [message.id, message]));
    if (missing.size === 0) return { texts };
    try {
      const { session } = this;
      const response = await this.options.server.call([bodiesCall(this.options.accountId, [...missing.keys()], "b")], new AbortController().signal);
      const { list } = new Answers(response.methodResponses, this.options.accountId).emails("b", [...missing.keys()]);
      const same = list.filter(({ id, blobId }) => (missing.get(id)?.blobId ?? blobId) === blobId);
      for (const email of same) texts.set(email.id, { ...missing.get(email.id), ...email });
      // Only what is known to be of the policy that is written next to it.
      if (session !== undefined && session === this.session && response.sessionState === session.heard)
        await rows?.contents.keep(same, session.policy, { now, used: now, most: this.bodies.most }).catch(() => undefined);
      return { texts };
    } catch (thrown) {
      return { texts, error: apiErrorFromThrown(thrown).kind };
    }
  }

  /** Those of these messages whose text is on the phone, with it, and without asking anybody. Never rejects. */
  async kept(messages: readonly Email[]): Promise<ReadonlyMap<string, Email>> {
    const rows = await this.load().then(
      () => this.rows,
      () => undefined,
    );
    // What is here may be of a policy that the server does not have any more.
    await this.heardSession();
    // Looked at after the wait: that may be when the server said no.
    const bodies = this.isShut ? undefined : await rows?.contents.bodies(messages.flatMap(({ blobId }) => blobId ?? [])).catch(() => undefined);
    if (bodies === undefined || bodies.size === 0) return new Map();
    rows?.contents.opened([...bodies.keys()], Math.floor(this.now() / SECOND)).catch(() => undefined);
    return new Map(
      messages.flatMap((message): [string, Email][] => {
        const body = bodies.get(message.blobId ?? "");
        return body === undefined ? [] : [[message.id, { ...body, ...message }]];
      }),
    );
  }

  private async heardSession(): Promise<void> {
    if (this.isTold || !this.goesOn()) return;
    await within(new Promise<void>((resolve) => this.hearers.push(resolve)), POLICY_WAIT_MS, undefined, this.options.timer);
    // Once is enough: whoever opens the next one does not wait for the same.
    this.isTold = true;
  }

  private tellHearers(): void {
    this.isTold = true;
    for (const resolve of this.hearers.splice(0)) resolve();
  }

  // -------------------------------------------------------------------------
  // one thing after another
  // -------------------------------------------------------------------------

  private async run(): Promise<void> {
    // Somebody has a reason to go on, and the last step may already have found that there is nothing to do.
    this.again = true;
    if (this.running || !this.goesOn()) return;
    this.running = true;
    this.alarm += 1;
    clearTimeout(this.timeout);
    let isLater = false;
    try {
      while (this.goesOn()) {
        this.again = false;
        const kind = this.next();
        if (kind === undefined) break;
        const { signal } = this.abort;
        try {
          const did = await this.step(kind);
          this.tries[kind] = 0;
          this.renewals = 0;
          if (this.failing === kind) {
            this.failing = undefined;
            this.trouble = undefined;
          }
          if (kind === "round" && !this.wanted) {
            this.rounds += 1;
            this.settle(true);
          }
          this.options.onChange?.();
          if (!did && !this.hasMore()) break;
        } catch (thrown) {
          // Cut because the app was not on the screen, and it is again.
          if (this.goesOn() && signal.aborted) continue;
          if (!this.goesOn()) break;
          const madeRoom = await this.makesRoom(thrown);
          if (this.failed(kind, thrown)) continue;
          // Soon, and not at once: each time it asks the server for the same.
          if (madeRoom) this.until = { round: this.now() + ROOM_PAUSE, fill: this.now() + ROOM_PAUSE };
          if (this.trouble === "network") {
            this.wakeLater();
            isLater = true;
            await this.alone();
          }
          break;
        }
      }
    } finally {
      this.running = false;
      this.settle(false);
      if (!isLater) this.wakeLater();
      this.options.onChange?.();
    }
    // It came back to the front while the last request was being cut.
    if (this.goesOn() && ((this.wanted && this.next() === "round") || (isLater && this.again))) void this.run();
  }

  // Apart from the fields, that may change while something is awaited.
  private hasMore(): boolean {
    return this.again || (this.wanted && this.until.round <= this.now());
  }

  private goesOn(): boolean {
    return this.front && !this.closed && !this.asleep;
  }

  /** The disk is full, and there was something to let go of. The files went already (keeper.ts). */
  private async makesRoom(thrown: unknown): Promise<boolean> {
    const { rows } = this;
    if (!(thrown instanceof StoreError) || thrown.trouble !== "full" || rows === undefined) return false;
    return await this.bodies.giveRoom(rows).catch(() => false);
  }

  private settle(equal: boolean): void {
    for (const resolve of this.waiters.splice(0)) resolve(equal);
  }

  /** What there is to hear goes before what is missing. */
  private next(): Kind | undefined {
    const now = this.now();
    if (this.until.round <= now && (this.wanted || this.state === undefined || this.needsPass(this.state) !== undefined)) return "round";
    // Without knowing what changed, nothing is added.
    if (this.wanted || this.state === undefined || this.until.fill > now) return undefined;
    return "fill";
  }

  private wakeLater(): void {
    const until = this.wanted ? this.until.round : this.until.fill;
    if (!this.goesOn() || this.failing === undefined || until === 0) return;
    const { timer } = this.options;
    const alarm = (this.alarm += 1);
    const work = (): void => {
      if (alarm === this.alarm) void this.run();
    };
    const ms = Math.max(until - this.now(), SECOND);
    if (timer === undefined) this.timeout = setTimeout(work, ms);
    else timer(work, ms);
  }

  /** True: go on with something else. False: nothing more until somebody asks, or a pause ends. */
  private failed(kind: Kind, thrown: unknown): boolean {
    // Not for ever: behind one name there may be two servers, each with its own.
    if (thrown instanceof Renewed && (this.renewals += 1) <= MOST_RENEWALS) return true;
    if (thrown instanceof Stopped) return false;
    if (kind === "round") this.wanted = true;
    const fail = (trouble: SyncTrouble, ms: number, kinds: readonly Kind[] = [kind]): void => {
      this.tellHearers();
      this.trouble = trouble;
      this.failing = kind;
      this.tries[kind] += 1;
      for (const one of kinds) this.until[one] = this.now() + ms;
    };
    if (thrown instanceof Resting) {
      fail("resting", thrown.until - this.now(), ["round"]);
      this.failing = "round";
      this.wanted = true;
      return true;
    }
    if (thrown instanceof OldServer) {
      // Nothing is known of how it cleans, nor of what its ids name.
      this.isRefused = true;
      this.session = undefined;
      fail("oldServer", HOUR, ["round", "fill"]);
      this.failing = "round";
      this.wanted = true;
      return false;
    }
    if (thrown instanceof StoreError && thrown.trouble === "full") {
      // The transaction left nothing, and what is here is as it was. The list asks the server meanwhile.
      fail("full", MINUTE * Math.min(2 ** this.tries[kind], 60), ["round", "fill"]);
      return false;
    }
    if (thrown instanceof StoreError) {
      // Whoever opens it decides what to do with one that is damaged (copy.ts).
      this.loading = undefined;
      this.rows = undefined;
      this.state = undefined;
      fail(thrown.trouble === "failing" ? "failing" : "store", HOUR, ["round", "fill"]);
      return false;
    }
    // Text that is no JSON is the page of a Wi-Fi that wants somebody to sign in, and not the server.
    const error = thrown instanceof SyntaxError || (thrown instanceof ApiError && thrown.kind === "aborted") ? new ApiError("network", "no answer") : thrown;
    if (error instanceof ApiError && isTemporary(error)) {
      fail("network", pauseBeforeReopening(error, this.tries[kind]));
      return false;
    }
    if (thrown instanceof ApiError && thrown.kind !== "jmap" && thrown.kind !== "unknown") {
      this.isRefused = true;
      fail("session", HOUR, ["round", "fill"]);
      return false;
    }
    // It will most likely say the same: each time it is asked less.
    fail("answers", Math.min(MINUTE * 2 ** this.tries[kind], HOUR));
    return true;
  }

  private async step(kind: Kind): Promise<boolean> {
    await this.load();
    this.stillHere();
    // Nothing is done with what is here until the server says that it is still the same one.
    if (this.session === undefined) await this.askSession();
    if (kind === "round") {
      this.early = undefined;
      const pass = this.state === undefined ? "first" : this.needsPass(this.state);
      if (pass !== undefined) await this.begin(pass);
      this.wanted = false;
      try {
        await this.round();
      } catch (thrown) {
        this.wanted = true;
        throw thrown;
      }
      return true;
    }
    return await this.fill();
  }

  private load(): Promise<void> {
    return (this.loading ??= (async () => {
      const rows = await this.options.copy();
      const { signal } = this.abort;
      const [stored, mailboxes] = [await rows.meta(KEY), await rows.mailboxes()];
      // One that begins again does not know what the session said to the one before.
      if (this.session !== undefined) await this.follow(rows, this.session.policy);
      // It was erased while it was read.
      if (signal !== this.abort.signal && !this.closed && this.loading === undefined) throw new StoreError("closed");
      this.mailboxes = mailboxes;
      this.state = stored === undefined ? undefined : (JSON.parse(stored) as State);
      this.rows = rows;
    })().catch((error: unknown) => {
      this.loading = undefined;
      throw error;
    }));
  }

  private stillHere(): void {
    if (!this.goesOn()) throw new Stopped();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  // -------------------------------------------------------------------------
  // asking
  // -------------------------------------------------------------------------

  private async askSession(): Promise<void> {
    const { signal } = this.abort;
    const session = await this.gated(() => this.options.server.session(signal));
    this.stillHere();
    if (session.accounts[this.options.accountId] === undefined) throw new ApiError("not-provisioned", "the session does not list the account");
    const epoch = epochOf(session);
    this.isOldMuu = isOldMuu(session);
    if (epoch === null && this.options.onlyExact === true) throw new OldServer();
    const { htmlPolicy } = (session.capabilities[CAP_SYNC] ?? {}) as { readonly htmlPolicy?: unknown };
    // A server that does not say it has one that never changes: none, or the one it always had.
    const policy = typeof htmlPolicy === "string" ? htmlPolicy : "";
    // Before anything else is asked: from here on, nothing that was kept under another one is given.
    const isOther = this.rows !== undefined && (await this.follow(this.rows, policy));
    const { maxObjectsInGet } = (session.capabilities["urn:ietf:params:jmap:core"] ?? {}) as { readonly maxObjectsInGet?: unknown };
    this.session = {
      heard: session.state,
      epoch,
      inGet: typeof maxObjectsInGet === "number" && maxObjectsInGet > 0 ? Math.max(Math.min(maxObjectsInGet, MOST_IN_GET), LEAST_IN_GET) : MOST_IN_GET,
      policy,
    };
    this.isRefused = false;
    this.tellHearers();
    if (isOther) for (const listener of this.renewed) listener();
  }

  /** What is kept is of this policy, or is not given any more. True when it was of another one. */
  private async follow({ contents }: MailRows, policy: string): Promise<boolean> {
    if ((await contents.policy()) === policy) return false;
    await contents.setPolicy(policy);
    this.bodies.renewed();
    return true;
  }

  /** The copy is being erased. What was on its way is not written, and it begins again from what there is. */
  reset(): void {
    this.cut();
    this.abort = new AbortController();
    this.loading = undefined;
    this.rows = undefined;
    this.state = undefined;
    this.mailboxes = [];
    this.odd = new Set();
    if (this.front) void this.hear();
  }

  private cut(): void {
    this.abort.abort();
    this.early = undefined;
  }

  private gated<T>(work: () => Promise<T>): Promise<T> {
    return this.options.gate === undefined ? work() : this.options.gate.pass(work);
  }

  private get exact(): boolean {
    return typeof this.session?.epoch === "string";
  }

  private send(calls: readonly JmapInvocation[]): Promise<JmapResponse> {
    const { signal } = this.abort;
    this.stillHere();
    return this.gated(() => this.options.server.call(calls, signal));
  }

  /** Asks, and does not give an answer that is of another epoch. */
  private async ask(calls: readonly JmapInvocation[], sent = this.send(calls)): Promise<Answers> {
    const response = await sent;
    this.stillHere();
    if (!Array.isArray(response.methodResponses)) throw new Unsound("no answers");
    const { session } = this;
    if (session !== undefined && response.sessionState !== session.heard) {
      await this.askSession();
      if (this.session !== undefined) {
        if (this.session.epoch !== session.epoch) throw new Renewed();
        // With two stores behind one name the answer may be of one and the session of the other.
        if (this.session.heard !== response.sessionState) throw new Renewed();
      }
    }
    this.isRefused = false;
    this.tellHearers();
    return new Answers(response.methodResponses, this.options.accountId);
  }

  private call(name: string, args: Readonly<Record<string, unknown>>, id: string): JmapInvocation {
    return [name, { accountId: this.options.accountId, ...args }, id];
  }

  private getCall(id: string, ids: Readonly<Record<string, unknown>>, isLight = false): JmapInvocation {
    return this.call("Email/get", { ...ids, properties: isLight ? LIGHT_PROPERTIES : HEADERS }, id);
  }

  /** The conversations of what that call brings. */
  private threadsCall(id: string, of: string): JmapInvocation {
    return this.call("Thread/get", backRef("ids", { resultOf: of, name: "Email/get", path: "/list/*/threadId" }), id);
  }

  /** These messages, in as many requests as the server wants. */
  private async get(ids: readonly string[], { light = false, threads = false } = {}): Promise<Heard> {
    const found: Email[] = [];
    const gone: string[] = [];
    const members = new Map<string, readonly string[]>();
    for (const some of chunks(ids, this.session?.inGet ?? MOST_IN_GET)) {
      const answers = await this.ask([this.getCall("g", { ids: some }, light), ...(threads ? [this.threadsCall("t", "g")] : [])]);
      const got = answers.emails("g", some);
      found.push(...got.list);
      gone.push(...got.notFound);
      if (threads) for (const [id, emailIds] of answers.threads("t", got.list)) members.set(id, emailIds);
    }
    return { full: light ? [] : found, light: light ? found : [], gone, threads: members };
  }

  // -------------------------------------------------------------------------
  // looking at everything again (§7.4, §7.5)
  // -------------------------------------------------------------------------

  private needsPass(state: State): "epoch" | "check" | undefined {
    if (this.session === undefined) return undefined;
    if (state.epoch !== this.session.epoch) return "epoch";
    // An old server does not tell of everything. Nothing is left out for more than a week.
    // One that does has no other net against a defect of its own, and is looked at once a month.
    const isOld = Math.abs(this.now() - state.checkedAt) >= (this.exact ? MONTH : WEEK);
    if (isOld && !state.checking && !(this.exact && this.options.isMetered?.() === true) && this.nextPass(state) <= this.now()) return "check";
    return undefined;
  }

  /** Each one is some megabytes. A server that asks for them all the time does not get them. */
  private nextPass({ passes }: State): number {
    const now = this.now();
    const today = passes.filter((at) => at <= now && now - at < DAY);
    return (today.at(-1) ?? 0) + ([0, 10 * MINUTE, HOUR][today.length] ?? DAY);
  }

  /**
   * From here on nothing is trusted until it is seen again, and nothing leaves the screen.
   * `check` goes on from the same state: it lost nothing, and looks anyway.
   */
  private async begin(why: "first" | "gap" | "epoch" | "check"): Promise<void> {
    const now = this.now();
    const before = this.state;
    if (before !== undefined && this.nextPass(before) > now) throw new Resting(this.nextPass(before));
    // In this order: what changes after the state is heard.
    const answers = await this.ask([this.getCall("s", { ids: [] }, true), this.call("Mailbox/get", { ids: null }, "m")]);
    const mailboxes = answers.mailboxes("m");
    const cursor = { state: answers.text("s", "state"), at: now };
    const state: State = {
      epoch: this.session?.epoch ?? null,
      cursors: why === "check" && before !== undefined ? before.cursors : [cursor],
      pass: (before?.pass ?? 0) + 1,
      checking: before !== undefined,
      renewed: why === "epoch" || (before?.checking === true && before.renewed),
      walks: {},
      passes: before === undefined ? [] : [...before.passes.filter((at) => at <= now && now - at < DAY), now],
      checkedAt: now,
      trimmedAt: before?.trimmedAt ?? now,
      ...(before !== undefined && Math.abs(now - before.meteredAt) < DAY ? { metered: before.metered, meteredAt: before.meteredAt } : { metered: 0, meteredAt: now }),
      ...(before?.lastSync === undefined ? {} : { lastSync: before.lastSync }),
    };
    await this.save(state, { mailboxes, ...(why === "epoch" ? { renamed: renamedIn(this.mailboxes, mailboxes) } : {}) });
  }

  private async save(state: State, change: Parameters<MailRows["write"]>[0] = {}): Promise<void> {
    this.stillHere();
    const { rows } = this;
    if (rows === undefined) throw new Stopped();
    const { mailboxes } = change;
    const folders = new Set((mailboxes ?? this.mailboxes).map(({ id }) => id));
    // A folder that is not there any more is not walked, nor remembered.
    const next = { ...state, walks: Object.fromEntries(Object.entries(state.walks).filter(([id]) => folders.has(id))) };
    await rows.write({ ...change, pass: next.pass, meta: { [KEY]: JSON.stringify(next) } });
    // It was erased meanwhile, and what is known is of the one before.
    if (this.rows !== rows) throw new Stopped();
    this.state = next;
    if (mailboxes !== undefined) this.mailboxes = mailboxes;
  }

  private get known(): State {
    if (this.state === undefined) throw new Stopped();
    return this.state;
  }

  // -------------------------------------------------------------------------
  // one round (§7.2)
  // -------------------------------------------------------------------------

  private async round(): Promise<void> {
    this.empty = 0;
    let more = this.exact ? await this.exactRound(true) : await this.plainRound();
    // Not for ever: every page is written, so what is left goes on from there after a pause.
    for (let pages = 1; more; pages += 1) {
      if (pages >= MOST_PAGES) throw new Unsound("a round that does not end");
      more = await this.exactRound(false);
    }
  }

  /** What changed and what it is now, in one request. True when there is more. */
  private async exactRound(isFirst: boolean): Promise<boolean> {
    const since = this.known.cursors.at(-1)?.state ?? "";
    // The first ones are most likely new mail, and are wanted whole. With many, it is a folder that is being filled.
    const most = Math.min(isFirst ? 100 : MOST_IN_GET, this.session?.inGet ?? MOST_IN_GET);
    const from = (path: string): Readonly<Record<string, unknown>> => backRef("ids", { resultOf: "c", name: "Email/changes", path });
    const answers = await this.ask([
      this.call("Email/changes", { sinceState: since, maxChanges: most }, "c"),
      this.getCall("n", from("/created"), !isFirst),
      this.threadsCall("nt", "n"),
      this.getCall("u", from("/updated"), true),
      this.threadsCall("ut", "u"),
      this.call("Mailbox/get", { ids: null }, "m"),
    ]);
    if (answers.error("c") === "cannotCalculateChanges") {
      await this.begin("gap");
      return true;
    }
    const { created, updated, destroyed, newState, more } = answers.changes("c");
    // It would go on for ever.
    if (more && newState === since) throw new Unsound("more, and from the same place");
    const count = created.length + updated.length + destroyed.length;
    if (count > most) throw new Unsound("more than was asked for");
    this.empty = count === 0 ? this.empty + 1 : 0;
    if (more && this.empty >= MOST_EMPTY) throw new Unsound("more, and nothing in it");
    const news = answers.emails("n", created);
    const changed = answers.emails("u", updated);
    const mailboxes = answers.mailboxes("m");
    const now = this.now();
    await this.take(
      {
        full: isFirst ? news.list : [],
        light: isFirst ? changed.list : [...news.list, ...changed.list],
        gone: [...destroyed, ...news.notFound, ...changed.notFound],
        threads: new Map([...answers.threads("nt", news.list), ...answers.threads("ut", changed.list)]),
      },
      (state) => ({ ...state, cursors: [{ state: newState, at: now }], ...(more ? {} : { lastSync: now }) }),
      mailboxes,
    );
    if (!more && count === 0) await this.count(mailboxes);
    return more;
  }

  /**
   * With a server that does not promise to tell of everything: from a state that is some
   * minutes old, and a page that is not the last one is a gap. What it still does not hear,
   * the weekly look finds.
   */
  private async plainRound(): Promise<boolean> {
    const now = this.now();
    const { cursors } = this.known;
    const old = cursors.findLastIndex(({ at }) => at <= now - OVERLAP_MS);
    const kept = cursors.slice(Math.max(old, 0));
    const answers = await this.ask([
      this.getCall("s", { ids: [] }, true),
      this.call("Email/changes", { sinceState: kept[0]?.state ?? "", maxChanges: 4096 }, "c"),
    ]);
    if (answers.error("c") === "cannotCalculateChanges" || (answers.error("c") === undefined && answers.changes("c").more)) {
      await this.begin("gap");
      return false;
    }
    const { created, updated, destroyed } = answers.changes("c");
    const cursor = { state: answers.text("s", "state"), at: now };
    const heard = await this.get([...new Set([...created, ...updated])], { light: true, threads: true });
    const mailboxes = (await this.ask([this.call("Mailbox/get", { ids: null }, "m")])).mailboxes("m");
    const last = kept.at(-1)?.at ?? 0;
    // With a clock that was put back, the ones there are count as made now.
    const next = last > now ? kept.map((one) => ({ ...one, at: Math.min(one.at, now) })) : now - last >= CURSOR_EVERY_MS ? [...kept, cursor] : kept;
    await this.take({ ...heard, gone: [...destroyed, ...heard.gone] }, (state) => ({ ...state, cursors: next, lastSync: now }), mailboxes);
    if (created.length + updated.length + destroyed.length === 0) await this.count(mailboxes);
    return false;
  }

  /** The net under the walks: when nothing changes, a folder that is all here has as many as the server says. */
  private async count(mailboxes: readonly Mailbox[]): Promise<void> {
    const { state, rows } = this;
    if (state === undefined || rows === undefined || state.checking) return;
    const before = this.odd;
    const odd = new Set<string>();
    for (const { id, totalEmails } of mailboxes) if (state.walks[id]?.from === null && (await rows.countIn(id)) !== totalEmails) odd.add(id);
    this.odd = odd;
    // If looking did not help, it is not tried again for a week.
    const canLook = state.pass === 1 || (Math.abs(this.now() - state.checkedAt) >= WEEK && this.nextPass(state) <= this.now());
    if (odd.size === 0 || !canLook) return;
    // Once may be a message that arrived between both answers. Twice, with nothing new, is not.
    if ([...odd].some((id) => before.has(id))) await this.begin("check");
    else this.wanted = true;
  }

  // -------------------------------------------------------------------------
  // writing what was heard
  // -------------------------------------------------------------------------

  /**
   * Writes what belongs here: messages of a conversation that is here already or that has one
   * in a window, with the rest of it. The new state goes with the last of them. If it is cut
   * before, the old state tells of all of them again.
   */
  private async take(heard: Heard, next: (state: State) => State, mailboxes?: readonly Mailbox[], isInWindow = this.window(mailboxes)): Promise<void> {
    const { rows } = this;
    if (rows === undefined) throw new Stopped();
    const state = this.known;
    const full = new Map(heard.full.map((email) => [email.id, email]));
    const light = new Map(heard.light.filter(({ id }) => !full.has(id)).map((email) => [email.id, email]));
    const all: readonly Light[] = [...full.values(), ...light.values()];
    const gone = new Set(heard.gone.filter((id) => !full.has(id) && !light.has(id)));
    // Without Map.groupBy: the engine of the phone does not have it.
    const byThread = new Map<string, Light[]>();
    for (const email of all) byThread.set(threadOf(email), [...(byThread.get(threadOf(email)) ?? []), email]);
    const membersOf = (thread: string): readonly string[] => (heard.threads.get(thread) ?? []).filter((id) => !gone.has(id));
    const ids = [...byThread.keys()].flatMap(membersOf);
    const [known, threadsHere] = [await rows.known([...new Set([...ids, ...all.map(({ id }) => id)])]), await rows.knownThreads([...byThread.keys()])];
    const isOther = (email: Light): boolean => {
      const row = known.get(email.id);
      return row !== undefined && !isSame(row, email);
    };
    if (!state.renewed && !state.checking && all.some((email) => isOther(email) && known.get(email.id)?.blob !== email.blobId)) {
      // An id with other bytes: it is another store, and nobody said so (§7.2).
      await this.begin("epoch");
      throw new Renewed();
    }
    const kept = [...byThread].filter(([thread, some]) => threadsHere.has(thread) || some.some((email) => known.has(email.id) || isInWindow(email)));

    // The headers of what is not here: from a message with the same bytes, or from the server.
    const wanted = new Set(kept.flatMap(([thread, some]) => [...some.map(({ id }) => id), ...membersOf(thread)]).filter((id) => !full.has(id)));
    const missing = [...wanted].filter((id) => {
      const email = light.get(id);
      return email === undefined ? !known.has(id) : !known.has(id) || isOther(email);
    });
    const borrowed = state.checking ? await this.borrow(rows, missing.flatMap((id) => light.get(id) ?? []), new Set([...wanted, ...full.keys()]), state) : { emails: [], gone: [] };
    for (const email of borrowed.emails) full.set(email.id, email);
    for (const id of borrowed.gone) gone.add(id);
    const rest = await this.get(missing.filter((id) => !full.has(id)));
    for (const email of rest.full) full.set(email.id, email);
    for (const id of rest.gone) gone.add(id);

    const groups = kept.map(([thread, some]) => {
      const members = [...new Set([...some.map(({ id }) => id), ...membersOf(thread)])].filter((id) => !gone.has(id));
      return {
        emails: members.flatMap((id) => full.get(id) ?? []),
        light: members.flatMap((id) => (full.has(id) ? [] : (light.get(id) ?? []))),
      };
    });
    const size = this.options.small === true ? SMALL_BATCH : BATCH;
    // What leaves goes first: a conversation without one of its messages is still one.
    const batches: { emails: readonly Email[]; light: readonly Light[]; gone: readonly string[] }[] = chunks([...gone], size).map((some) => ({ emails: [], light: [], gone: some }));
    for (const group of groups) {
      const last = batches.at(-1);
      const count = last === undefined ? Infinity : last.emails.length + last.light.length + last.gone.length;
      if (last === undefined || count + group.emails.length + group.light.length > size) batches.push({ ...group, gone: [] });
      else batches[batches.length - 1] = { emails: [...last.emails, ...group.emails], light: [...last.light, ...group.light], gone: last.gone };
    }
    for (const batch of batches.slice(0, -1)) {
      this.stillHere();
      await rows.write({ ...batch, pass: state.pass });
    }
    await this.save(next(state), { ...batches.at(-1), ...(mailboxes === undefined ? {} : { mailboxes }) });
    if (kept.length > 0 || gone.size > 0) this.bodies.news();
  }

  /** The headers of messages with the same bytes. After another epoch, the row that had them goes: it is the same message with its new id. */
  private async borrow(rows: MailRows, emails: readonly Light[], heard: ReadonlySet<string>, { pass, renewed }: State): Promise<{ readonly emails: readonly Email[]; readonly gone: readonly string[] }> {
    const here = await rows.byBlob(emails.flatMap(({ blobId }) => blobId ?? []));
    const gone = new Set<string>();
    const found = emails.flatMap((email): Email[] => {
      const same = here.get(email.blobId ?? "") ?? [];
      const [first] = same;
      if (first === undefined) return [];
      const old = same.find(
        ({ email: { id, mailboxIds, receivedAt }, seen }) =>
          seen < pass && !heard.has(id) && !gone.has(id) && secondOf(receivedAt) === secondOf(email.receivedAt) && Object.keys(mailboxIds ?? {}).some((folder) => email.mailboxIds?.[folder] === true),
      );
      if (renewed && old !== undefined) gone.add(old.email.id);
      const { threadId: _thread, ...headers } = first.email;
      return [{ ...headers, ...email }];
    });
    return { emails: found, gone: [...gone] };
  }

  // -------------------------------------------------------------------------
  // the walks (§7.6)
  // -------------------------------------------------------------------------

  /** The second from which every folder is kept. */
  private floor(): number {
    return Math.floor((this.now() - WINDOW_DAYS * DAY) / SECOND);
  }

  /**
   * What is kept because of its date and its folder: what {@link covered} says that is here
   * has to come in when it is heard of, also when it is older than the window by now.
   */
  private window(mailboxes = this.mailboxes, floor = this.floor()): (email: Light) => boolean {
    const inbox = mailboxes.find(({ role }) => role === "inbox")?.id;
    const { walks } = this.known;
    return (email) =>
      Object.entries(email.mailboxIds ?? {}).some(([id, isIn]) => {
        const { from } = walks[id] ?? {};
        return isIn && (id === inbox || from === null || secondOf(email.receivedAt) >= Math.min(from ?? floor, floor));
      });
  }

  private nextWalk(state: State): { readonly id: string; readonly floor: number | null } | undefined {
    const floor = this.floor();
    const isMissing = (id: string, to: number | null): boolean => {
      const { from, cut } = state.walks[id] ?? {};
      return cut !== true && from !== null && (from === undefined || to === null || from > to);
    };
    const inbox = this.mailboxes.find(({ role }) => role === "inbox")?.id;
    if (inbox !== undefined && isMissing(inbox, floor)) return { id: inbox, floor };
    const other = this.mailboxes.find(({ id }) => id !== inbox && isMissing(id, floor));
    if (other !== undefined) return { id: other.id, floor };
    return inbox !== undefined && isMissing(inbox, null) ? { id: inbox, floor: null } : undefined;
  }

  private get most(): number {
    return this.options.most ?? MOST;
  }

  private metered(count: number): number {
    return this.options.isMetered?.() === true ? count : 0;
  }

  /** One page, or one look at what no walk saw. False when nothing is missing. */
  private async fill(): Promise<boolean> {
    const state = this.known;
    const walk = this.nextWalk(state);
    this.isWaiting = (walk !== undefined || state.checking) && state.metered >= MOST_METERED && !this.evenIfMetered && this.options.isMetered?.() === true;
    // It costs no data. One time each: neither waits for the other to have nothing.
    this.wordsWent = !this.wordsWent && (await this.words(this.isWaiting || (walk === undefined && !state.checking)));
    if (this.wordsWent) return true;
    // First the list of what is recent, then its text, and then the rest of the Inbox.
    if (!state.checking && (this.isWaiting || walk === undefined || walk.floor === null) && (await this.ahead())) return true;
    // But what somebody reads first is of today, and may not wait for the list of ninety days: it takes turns with it.
    this.textsWent = !this.textsWent && !state.checking && Object.keys(state.walks).length > 0 && (await this.ahead(true));
    if (this.textsWent) return true;
    if (this.isWaiting) return this.words(true);
    // What is here is looked at again also with little room: until then nothing that waits can leave (§7.5).
    if (walk !== undefined && (state.checking || !(await this.bodies.isShort()))) await this.page(walk.id, walk.floor);
    else if (state.checking) await this.lookAtTheRest();
    else {
      this.evenIfMetered = false;
      const { rows } = this;
      const did = (rows !== undefined && (await this.bodies.tidy(rows))) || (await this.trim()) || (await this.words(true));
      if (!did) await this.look();
      return did;
    }
    return true;
  }

  /**
   * The next page of a walk, asked for while the one before is written: a phone takes as long to
   * write one as a server to give it. It is written only if nothing else was heard in between.
   * A round lets go of it, because what it told would be undone by an answer from before; and
   * what changed after it was asked for is told by the next round, as with any other page.
   */
  private askEarly(mailbox: string, progress: Progress, floor: number | null): void {
    const goesOn = progress.at !== undefined && progress.cut !== true && progress.from !== null && (floor === null || (progress.from ?? Infinity) > floor);
    if (!goesOn || !this.exact || this.wanted || !this.goesOn() || this.options.isMetered?.() === true) return;
    const calls = this.pageCalls(mailbox, progress, this.limit);
    const sent = this.send(calls);
    // Whoever takes it hears that it failed. If nobody does, it is nobody's.
    sent.catch(() => undefined);
    this.early = { question: JSON.stringify(calls), sent };
  }

  private pageCalls(mailbox: string, { at = TOP }: Progress, limit: number): readonly JmapInvocation[] {
    return [
      this.call(
        "Email/query",
        {
          filter: { inMailbox: mailbox, ...(at.before === undefined ? {} : { before: dateOf(at.before) }) },
          sort: [{ property: "receivedAt", isAscending: false }],
          position: startOf(at),
          limit,
        },
        "q",
      ),
      this.getCall("g", backRef("ids", { resultOf: "q", name: "Email/query", path: "/ids" }), this.known.checking),
      this.threadsCall("t", "g"),
    ];
  }

  private get limit(): number {
    return Math.min(PAGE, this.session?.inGet ?? PAGE);
  }

  /** Some of what the index has to do by itself (words.ts). False: nothing, or not now. */
  private async words(isQuiet: boolean): Promise<boolean> {
    const { rows } = this;
    if (rows === undefined) return false;
    if (!(await rows.followFolders())) return this.bodies.forget(rows, isQuiet);
    // Their texts go too.
    this.bodies.news();
    return true;
  }

  /** With nothing else to do, what a search without a connection says first is looked for, and it does not wait for it. */
  private async look(): Promise<void> {
    await this.rows?.textSince().catch(() => undefined);
  }

  /** Nobody answers, and what needs no answer is done. Who waits for one does not wait for this. */
  private async alone(): Promise<void> {
    this.settle(false);
    this.options.onChange?.();
    this.again = false;
    const isFree = (): boolean => this.goesOn() && !this.again;
    try {
      while (isFree() && (await this.words(true)));
      if (isFree()) await this.look();
    } catch {
      // The next time that somebody asks for something.
    }
  }

  private async ahead(isSoon = false): Promise<boolean> {
    return this.rows !== undefined && (await this.bodies.ahead(this.rows, () => this.session?.policy, isSoon));
  }

  private async page(mailbox: string, floor: number | null): Promise<void> {
    const { exact } = this;
    const { checking, walks } = this.known;
    const walk = walks[mailbox] ?? {};
    const { at = TOP } = walk;
    const start = startOf(at);
    // The very first one is short: there is something to read.
    const limit = Math.min(Object.keys(walks).length === 0 ? FIRST_PAGE : PAGE, this.limit);
    const calls = this.pageCalls(mailbox, walk, limit);
    const { early } = this;
    this.early = undefined;
    const answers = await this.ask(calls, early?.question === JSON.stringify(calls) ? early.sent : undefined);
    const { ids, most } = answers.query("q", limit);
    const { list, notFound } = answers.emails("g", ids);
    const again = Math.min(at.tail.length, at.position);
    const slips = walk.slips ?? 0;
    const put = (progress: Progress) => (state: State): State => ({
      ...state,
      walks: { ...state.walks, [mailbox]: { ...progress, pages: (walk.pages ?? 0) + 1 } },
      metered: state.metered + this.metered(ids.length - again),
    });

    if (again > 0 && slips < MOST_SLIPS && at.tail.some((id, n) => ids[n] !== id)) {
      // Something moved while it walked, and one may have been passed over.
      const position = exact ? 0 : Math.max(start - limit, 0);
      await this.save(put({ ...walk, at: { ...at, position, tail: [] }, slips: slips + 1 })(this.known));
      return;
    }

    const seconds = list.map(({ receivedAt }) => Math.floor(Date.parse(receivedAt ?? "") / SECOND)).filter((second) => !Number.isNaN(second));
    const [oldest, newest] = [seconds.reduce((a, b) => Math.min(a, b), Infinity), seconds.reduce((a, b) => Math.max(a, b), -Infinity)];
    // A server without the contract may give fewer than it was asked for, and not say it.
    const isEnd = exact ? ids.length < most : ids.length <= again;
    const position = start + ids.length;
    const from = Math.min(walk.from ?? Infinity, exact && oldest !== Infinity ? oldest + 1 : Infinity);
    // Whether nothing is missing down to the floor. An old server may sort by another date than the one it answers.
    const isBelow = floor !== null && (exact ? oldest < floor : newest < floor);
    let next: Progress;
    if (exact && oldest !== Infinity && (at.before === undefined || oldest + 1 < at.before)) {
      // The oldest second may be cut, so the next page has it again, whole.
      next = { at: { before: oldest + 1, position: 0, tail: [] } };
    } else if (position + PAGE >= this.most) {
      // Nobody can walk farther. What is left of this second, and what is under it, is asked for to the server.
      next = { cut: true };
    } else {
      // Never a whole page: a server that gives few at a time would give the same ones for ever.
      const again = Math.min(OVERLAP, Math.floor(ids.length / 4));
      next = { at: { ...at, position, tail: again === 0 ? [] : ids.slice(-again) }, slips };
    }
    const isInWindow = this.window(undefined, floor ?? undefined);
    // Also the pages before: an old server may give what is out of the window in the middle of the rest.
    const isWhole = walk.partial !== true && list.every(isInWindow);
    let progress: Progress;
    if (isEnd && isWhole) progress = { from: null };
    else if (floor !== null && (isEnd || isBelow)) {
      // What was left out of this page has to come again, if it is wanted some day.
      progress = { ...(isWhole ? next : exact ? { at: { before: floor, position: 0, tail: [] } } : {}), from: floor };
    } else progress = { ...next, ...(from === Infinity ? {} : { from }), ...(isWhole ? {} : { partial: true }) };
    const isFull = (walk.pages ?? 0) + 1 >= MOST_WALKED || ((await this.rows?.countIn(mailbox)) ?? 0) >= this.most;
    if (progress.from !== null && isFull) progress = { ...progress, cut: true };
    this.askEarly(mailbox, progress, floor);
    await this.take({ full: checking ? [] : list, light: checking ? list : [], gone: notFound, threads: answers.threads("t", list) }, put(progress), undefined, isInWindow);
  }

  /** Not having been seen is not a proof. Each one is asked for by its id, and only that erases. */
  private async lookAtTheRest(): Promise<void> {
    const { rows } = this;
    const { pass } = this.known;
    const ids = (await rows?.unseen(pass, this.session?.inGet ?? MOST_IN_GET)) ?? [];
    if (ids.length === 0) {
      await this.save({ ...this.known, checking: false, renewed: false, checkedAt: this.now() });
      return;
    }
    const heard = await this.get(ids, { light: true, threads: true });
    await this.take(heard, (state) => ({ ...state, metered: state.metered + this.metered(ids.length) }));
  }

  /** What left its window goes, once a day and never while anything else is missing (§7.7). */
  private async trim(): Promise<boolean> {
    const { rows } = this;
    const state = this.known;
    const now = this.now();
    if (rows === undefined || Math.abs(now - state.trimmedAt) < DAY) return false;
    const floor = this.floor();
    const inbox = this.mailboxes.find(({ role }) => role === "inbox")?.id;
    const oldest = await rows.oldest();
    // First, that it is not all there any more. If the clock was wrong, it is walked again from there.
    // A folder with nothing under the floor loses nothing, and goes on being all here.
    const walks = Object.fromEntries(
      Object.entries(state.walks).map(([id, walk]): [string, Progress] =>
        id === inbox || (walk.from === null ? (oldest.get(id) ?? Infinity) >= floor : (walk.from ?? Infinity) >= floor) ? [id, walk] : [id, { from: floor, ...(this.exact ? { at: { before: floor, position: 0, tail: [] } } : {}) }],
      ),
    );
    const old = await rows.outside(inbox, floor, PAGE);
    await this.save({ ...state, walks, ...(old.length === 0 ? { trimmedAt: now } : {}) });
    if (old.length > 0) this.bodies.news();
    for (const some of chunks(old, SMALL_BATCH)) {
      this.stillHere();
      await rows.write({ gone: some.flat(), why: "age" });
    }
    if (old.length === 0) await rows.shrink();
    return true;
  }
}

/** Seconds as the server reads them. */
const dateOf = (second: number): string => new Date(second * SECOND).toISOString().replace(".000Z", "Z");

function chunks<T>(all: readonly T[], size: number): readonly (readonly T[])[] {
  return Array.from({ length: Math.ceil(all.length / size) }, (_none, n) => all.slice(n * size, (n + 1) * size));
}

/** What a folder is whatever its id: its role, or its whole name. */
export function folderKey(all: readonly Mailbox[], { name, parentId, role }: Mailbox, depth = 0): string {
  if (role !== null) return JSON.stringify([role]);
  const parent = depth > 20 ? undefined : all.find(({ id }) => id === parentId);
  return JSON.stringify([name, parent === undefined ? null : folderKey(all, parent, depth + 1)]);
}

/** Folders by their role, and those without one by their whole name (§7.5). */
export function renamedIn(before: readonly Mailbox[], after: readonly Mailbox[]): ReadonlyMap<string, string> {
  const now = new Map(after.map((mailbox) => [folderKey(after, mailbox), mailbox.id]));
  const taken = new Set<string>();
  const renamed = new Map<string, string>();
  for (const mailbox of before) {
    const id = now.get(folderKey(before, mailbox));
    if (id === undefined || taken.has(id)) continue;
    taken.add(id);
    renamed.set(mailbox.id, id);
  }
  return renamed;
}

/** What a request was answered. Whatever is not as the RFC says is {@link Unsound}, and nothing of it is written. */
class Answers {
  constructor(
    private readonly responses: readonly JmapInvocation[],
    private readonly accountId: string,
  ) {}

  private of(id: string): JmapInvocation {
    const found = this.responses.find(([, , of]) => of === id);
    if (found === undefined) throw new Unsound("a call without an answer");
    return found;
  }

  error(id: string): string | undefined {
    const [name, { type }] = this.of(id);
    return name === "error" ? String(type) : undefined;
  }

  private args(id: string): Readonly<Record<string, unknown>> {
    const error = this.error(id);
    if (error?.startsWith("server") === true) throw new ApiError("server-error", error);
    if (error !== undefined) throw new Unsound(error);
    const [, args] = this.of(id);
    // The mail of one account never goes into the copy of another.
    if (args.accountId !== this.accountId) throw new Unsound("another account");
    return args;
  }

  text(id: string, name: string): string {
    const { [name]: value } = this.args(id);
    if (typeof value !== "string" || value === "") throw new Unsound(name);
    return value;
  }

  private ids(id: string, name: string): readonly string[] {
    const { [name]: value } = this.args(id);
    if (!Array.isArray(value) || value.some((one) => typeof one !== "string")) throw new Unsound(name);
    return value as readonly string[];
  }

  private list(id: string): readonly { readonly id: string }[] {
    const { list } = this.args(id);
    if (!Array.isArray(list) || list.some((one: unknown) => typeof (one as { readonly id?: unknown } | null)?.id !== "string")) throw new Unsound("list");
    return list as readonly { readonly id: string }[];
  }

  /** Each of the ones asked for is there, or is said not to be. */
  emails(id: string, asked: readonly string[]): { readonly list: readonly Email[]; readonly notFound: readonly string[] } {
    const wanted = new Set(asked);
    const list = (this.list(id) as readonly Email[]).filter((email) => wanted.has(email.id));
    const notFound = (this.args(id).notFound === null ? [] : this.ids(id, "notFound")).filter((one) => wanted.has(one));
    const answered = new Set([...list.map((email) => email.id), ...notFound]);
    if (asked.some((one) => !answered.has(one))) throw new Unsound("a message that nobody says anything of");
    return { list, notFound };
  }

  /** The conversations of these messages: each one is there, or is said not to be. */
  threads(id: string, of: readonly Email[]): ReadonlyMap<string, readonly string[]> {
    const list = this.list(id) as readonly { readonly id: string; readonly emailIds?: unknown }[];
    const threads = new Map(
      list.map(({ id: thread, emailIds }): [string, readonly string[]] => {
        if (!Array.isArray(emailIds) || emailIds.some((one) => typeof one !== "string")) throw new Unsound("emailIds");
        return [thread, emailIds as readonly string[]];
      }),
    );
    const notFound = new Set(this.args(id).notFound === null ? [] : this.ids(id, "notFound"));
    if (of.some(({ threadId }) => threadId !== undefined && !threads.has(threadId) && !notFound.has(threadId))) throw new Unsound("a conversation that nobody says anything of");
    return threads;
  }

  mailboxes(id: string): readonly Mailbox[] {
    return this.list(id) as readonly Mailbox[];
  }

  changes(id: string): { readonly created: readonly string[]; readonly updated: readonly string[]; readonly destroyed: readonly string[]; readonly newState: string; readonly more: boolean } {
    return {
      created: this.ids(id, "created"),
      updated: this.ids(id, "updated"),
      destroyed: this.ids(id, "destroyed"),
      newState: this.text(id, "newState"),
      more: this.args(id).hasMoreChanges === true,
    };
  }

  /** `most`: how many it gives at most, when it is fewer than asked for. */
  query(id: string, asked: number): { readonly ids: readonly string[]; readonly most: number } {
    const { limit } = this.args(id);
    const most = typeof limit === "number" ? Math.min(limit, asked) : asked;
    if (most <= 0) throw new Unsound("limit");
    const ids = this.ids(id, "ids");
    if (ids.length > most) throw new Unsound("more than was asked for");
    return { ids, most };
  }
}
