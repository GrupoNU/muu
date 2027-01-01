import type { JmapInvocation } from "@muu/core/api/jmap";
import { DETAIL_PROPERTIES, type Email } from "@muu/core/mail/types";

import type { Missing } from "./contents";
import { StoreError } from "./db";
import type { MailRows } from "./mail";

/** What the phone says of itself. `free` in bytes; `saving`: the person asked it to save battery. */
export interface Conditions {
  readonly free: number;
  readonly saving: boolean;
}

export interface BodiesOptions {
  /** Without it, or while it fails, nothing is downloaded before somebody asks for it. */
  readonly conditions: (() => Promise<Conditions>) | undefined;
  readonly small: boolean;
  /** Data that costs money, and nobody said "download it now". */
  readonly isMetered: () => boolean;
  /** In milliseconds. */
  readonly now: () => number;
  readonly get: (some: readonly Pick<Missing, "id">[]) => Promise<readonly Email[]>;
  /** The server could not with these ones, and may with others. */
  readonly isAboutThem: (error: unknown) => boolean;
  /** The files that messages bring, when what is kept is put in order. */
  readonly tidyFiles: (() => Promise<void>) | undefined;
}

const DAY = 86_400;
const HOUR_MS = 3_600_000;
const MB = 1024 * 1024;

/** How long a body is kept, from when it arrived or was last opened (§7.7). */
export const BODY_DAYS = 30;
const METERED_DAYS = 7;
export const MOST_BYTES = { small: 50 * MB, other: 150 * MB } as const;
/** With less room than this in the phone, nothing is brought before it is asked for (§10.2). */
export const ENOUGH_ROOM = 500 * MB;
/** And with less than this, only what changed. */
export const LEAST_ROOM = 200 * MB;
/**
 * One request: so many, or as soon as they may be this large. The answer is parsed in one go, and
 * it is the size of it that counts. Each request has a price of its own, a signature of the
 * Keystore among it, that a few short messages did not pay.
 */
const AT_ONCE = { small: 10, other: 20 } as const;
const BYTES_AT_ONCE = { small: 256 * 1024, other: 512 * 1024 } as const;
/** The most of each half of a message that the server is asked for, as the reader always did. */
const MOST_VALUE = 512 * 1024;
const TIDIED_AT_ONCE = 50;
/** The newest messages, whose text does not wait for the rest of the list to be here. */
export const SOON = 200;

export const bodiesCall = (accountId: string, ids: readonly string[], id: string): JmapInvocation => [
  "Email/get",
  { accountId, ids, properties: DETAIL_PROPERTIES, fetchTextBodyValues: true, fetchHTMLBodyValues: true, maxBodyValueBytes: MOST_VALUE },
  id,
];

/**
 * Which bodies are brought before anybody asks for them, and when they go
 * (docs/specs/L2-mobile-store.md §7.7, §7.8, §10.1). One step at a time: sync.ts says when.
 */
export class Bodies {
  private isWanted = true;
  private isUntidy = true;
  private tidiedAt = 0;
  private scrolling = false;
  /** They were asked for and did not come. Not again until the app starts. */
  private passing = new Set<string>();
  /** One of a group made the server fail: from then on each one goes by itself. */
  private isNarrow = false;
  private failures = 0;
  private until = 0;
  /** Nothing newer than this second is missing: it was looked at, and nothing arrived since. */
  private upTo = Infinity;
  /** The text of the newest ones is here. */
  private isSoonDone = false;

  constructor(private readonly options: BodiesOptions) {}

  /** There may be something to bring, or something to take away. */
  news(): void {
    this.isWanted = true;
    this.isUntidy = true;
    this.isSoonDone = false;
    this.upTo = Infinity;
  }

  /** While a finger moves the list, nothing competes with it. */
  setScrolling(scrolling: boolean): void {
    this.scrolling = scrolling;
  }

  /** What is here was cleaned by another policy of the server. */
  renewed(): void {
    this.passing = new Set();
    this.news();
  }

  get most(): number {
    return MOST_BYTES[this.options.small ? "small" : "other"];
  }

  /** Some of the newest that are missing. False: nothing to bring, or not now. `isSoon`: only of the {@link SOON} newest messages. */
  async ahead(rows: MailRows, policy: () => string | undefined, isSoon = false): Promise<boolean> {
    const { conditions, now, small, get, isAboutThem } = this.options;
    if (conditions === undefined || !this.isWanted || (isSoon && this.isSoonDone) || this.scrolling || now() < this.until) return false;
    // Not knowing how the phone is, is not a reason to fill it.
    const { free, saving } = await conditions().catch((): Conditions => ({ free: 0, saving: true }));
    if (saving || free < ENOUGH_ROOM) return false;
    const second = Math.floor(now() / 1000);

    const recent = second - (this.options.isMetered() ? METERED_DAYS : BODY_DAYS) * DAY;
    const from = isSoon ? Math.max(recent, await rows.contents.secondAt(SOON)) : recent;
    // With no room, only what is newer than the least wanted: it takes its place. Anything else would come and go for ever.
    const isFull = await rows.contents.isOver(this.most * 0.95);
    const found = await rows.contents.missing(isFull ? Math.max(from, (await rows.contents.room()).least + 1) : from, this.passing, this.isNarrow ? 1 : AT_ONCE[small ? "small" : "other"], this.upTo);
    const some = firstOf(found, BYTES_AT_ONCE[small ? "small" : "other"]);
    if (some.length === 0) {
      if (this.upTo !== Infinity) {
        // From the top once more: something may have made room for something else.
        this.upTo = Infinity;
        return this.ahead(rows, policy, isSoon);
      }
      if (isSoon) this.isSoonDone = true;
      else this.isWanted = false;
      return false;
    }
    // The next ones are not looked for among those that are here already.
    this.upTo = some[0]?.second ?? Infinity;
    const before = policy();
    let emails: readonly Email[];
    try {
      emails = await get(some);
      this.failures = 0;
    } catch (error) {
      if (!isAboutThem(error)) throw error;
      if (some.length === 1) this.passing.add(some[0]?.blob ?? "");
      this.isNarrow = true;
      this.failures += 1;
      if (this.failures >= 3) {
        // It is not them.
        this.failures = 0;
        this.until = now() + HOUR_MS;
      }
      return true;
    }
    // It cleans in another way since it was asked: they are asked for again, and none is passed over.
    if (before === undefined || before !== policy()) return true;
    const blobs = some.map(({ blob }) => blob);
    try {
      await rows.contents.keep(emails, before, { now: second, used: 0, most: this.most });
    } catch (error) {
      // The rounds, that need little, go on.
      if (!(error instanceof StoreError) || error.trouble !== "full") throw error;
      this.until = now() + HOUR_MS;
      return false;
    }
    const here = await rows.contents.here(blobs);
    for (const blob of blobs) if (!here.has(blob)) this.passing.add(blob);
    return true;
  }

  /** Some of what nobody wants any more. False when it is in order. */
  async tidy(rows: MailRows): Promise<boolean> {
    const now = Math.floor(this.options.now() / 1000);
    if (rows.isTight && !(await this.isShort())) rows.isTight = false;
    if (!this.isUntidy && Math.abs(now - this.tidiedAt) < DAY) return false;
    const stale = await rows.contents.stale(now - BODY_DAYS * DAY, TIDIED_AT_ONCE);
    if (stale.length > 0) {
      await rows.contents.drop(stale);
      await rows.shrink();
      return true;
    }
    this.isUntidy = false;
    this.tidiedAt = now;
    await this.options.tidyFiles?.();
    return false;
  }

  /** So little room is left in the phone that nothing more is to be kept. Not knowing it is no reason to stop. */
  async isShort(): Promise<boolean> {
    const { free } = (await this.options.conditions?.().catch(() => undefined)) ?? { free: Infinity };
    return free < LEAST_ROOM;
  }

  /**
   * There is no room for what the rounds bring: some of what nobody opened goes, with its words. The
   * file stays as large: what goes back to the phone is somebody else's a moment later. False when
   * there is none.
   */
  async giveRoom(rows: MailRows): Promise<boolean> {
    this.until = this.options.now() + HOUR_MS;
    rows.isTight = true;
    const unopened = await rows.contents.unopened(TIDIED_AT_ONCE);
    if (unopened.length === 0) return false;
    await rows.contents.drop(unopened);
    return true;
  }

  /** The words of what left leave the file. False when there are none, or not now. */
  async forget(rows: MailRows, isQuiet: boolean): Promise<boolean> {
    return !this.scrolling && (await rows.forgetWords(Math.floor(this.options.now() / 1000), isQuiet));
  }
}

/** The size is that of the whole message, files included: most have less text than that. */
function firstOf(found: readonly Missing[], most: number): readonly Missing[] {
  let sum = 0;
  return found.filter(({ size }, n) => {
    sum += Math.min(size, 2 * MOST_VALUE);
    return n === 0 || sum <= most;
  });
}
