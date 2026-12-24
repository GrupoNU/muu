/**
 * Data kept on this device although its session ended.
 *
 * One ending keeps it: the server refuses the app password the session was
 * opened with (`appPasswordScope`). Nothing about the device or the person is
 * in doubt — they are asked for another password on the spot — and their
 * Outbox may hold mail they already pressed Send on. Every other ending erases
 * at once (`wipe.ts`).
 *
 * What is kept is in clear on disk, so it is kept for as little as it can be:
 *
 *   - the same mailbox signs in: it is theirs again;
 *   - another mailbox signs in: the kept rows are erased BEFORE that session
 *     opens;
 *   - nobody does: the cached mail goes after {@link KEPT_CACHE_TTL_MS}, the
 *     Outbox after {@link KEPT_OUTBOX_TTL_MS};
 *   - someone says "not me" on the sign-in form: everything goes at once.
 *
 * # The marker outlives every failure
 *
 * A marker in localStorage says whose data it is and since when. It is removed
 * only once an erasure is CONFIRMED, by a transaction that committed: a
 * browser that refused the erasure today is asked again at the next load
 * instead of being believed.
 */

import { browserStorage } from "../storage/browserStorage";
import {
  countRows,
  defaultFactory,
  eraseRows,
  STORE_ADDRESSES,
  STORE_BODIES,
  STORE_HEADERS,
  STORE_MAILBOXES,
  STORE_OUTBOX,
  type IdbFactory,
} from "./idb";
import { clearAccountKeys, KEPT_FOR_KEY, purgeServiceWorkerCaches, wipeAccountData } from "./wipe";

const HOUR_MS = 3_600_000;

/** How long cached mail is kept for a person who does not come back. */
export const KEPT_CACHE_TTL_MS = 24 * HOUR_MS;

/**
 * How long the Outbox is kept. Longer than the cache, which the server can
 * give back: an unsent message exists nowhere else.
 */
export const KEPT_OUTBOX_TTL_MS = 7 * 24 * HOUR_MS;

/** How often a sign-in form left open looks at the clock. */
export const KEPT_CHECK_INTERVAL_MS = HOUR_MS;

const CACHE_STORES = [STORE_MAILBOXES, STORE_HEADERS, STORE_BODIES, STORE_ADDRESSES] as const;
const ALL_STORES = [...CACHE_STORES, STORE_OUTBOX] as const;

interface Marker {
  readonly owner: string;
  readonly since: number;
}

/** What the functions below act on; tests pass their own. */
export interface KeptTargets {
  readonly storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined;
  readonly indexedDB?: (IdbFactory & Partial<Pick<IDBFactory, "deleteDatabase">>) | undefined;
  readonly now?: () => number;
}

function targets(given: KeptTargets): Required<Pick<KeptTargets, "now">> & KeptTargets {
  return {
    storage: "storage" in given ? given.storage : browserStorage(),
    indexedDB: "indexedDB" in given ? given.indexedDB : defaultFactory(),
    now: given.now ?? Date.now,
  };
}

function ownerOf(username: string): string {
  return username.trim().toLowerCase();
}

/**
 * The marker, or undefined when nothing is kept. One that cannot be read
 * belongs to nobody and is as old as can be, so it is erased, never handed on.
 */
function readMarker(storage: KeptTargets["storage"]): Marker | undefined {
  let raw: string | null;
  try {
    raw = storage?.getItem(KEPT_FOR_KEY) ?? null;
  } catch {
    return undefined;
  }
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<Marker> | null;
    if (typeof value?.owner === "string" && typeof value.since === "number") {
      return { owner: value.owner, since: value.since };
    }
  } catch {
    // Falls through to the unreadable case.
  }
  return { owner: "", since: 0 };
}

function removeMarker(storage: KeptTargets["storage"]): void {
  try {
    storage?.removeItem(KEPT_FOR_KEY);
  } catch {
    // Left behind, it causes one more erasure of nothing.
  }
}

/*
 * One at a time: an expiry running while someone signs in must finish before
 * their session opens the database.
 */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work, work);
  last = next.catch(() => undefined);
  return next;
}

/** Marks the local data as kept for `username`. False when it cannot be marked. */
export function keepDataFor(username: string, given: KeptTargets = {}): boolean {
  const { storage, now } = targets(given);
  const owner = ownerOf(username);
  if (storage === undefined || owner === "") return false;
  try {
    storage.setItem(KEPT_FOR_KEY, JSON.stringify({ owner, since: now() } satisfies Marker));
    return true;
  } catch {
    return false;
  }
}

/**
 * Settles kept data before a session starts: the same mailbox gets it back;
 * for any other, everything that is not the new account's own is erased first.
 *
 * Only the others' rows, not the whole database, because the erasure may be a
 * retry of one that failed: the account signing in may by now have an Outbox
 * of its own.
 */
export function settleKeptData(
  username: string,
  accountId: string,
  given: KeptTargets = {},
): Promise<void> {
  const { storage, indexedDB } = targets(given);
  if (readMarker(storage) === undefined) return Promise.resolve();
  return inTurn(async () => {
    const marker = readMarker(storage);
    if (marker === undefined) return;
    if (marker.owner === ownerOf(username)) {
      removeMarker(storage);
      return;
    }
    clearAccountKeys(storage);
    await purgeServiceWorkerCaches();
    if (await eraseRows(indexedDB, ALL_STORES, accountId)) removeMarker(storage);
  });
}

/** Erases what has been kept long enough. Run while nobody is signed in. */
export function expireKeptData(given: KeptTargets = {}): Promise<void> {
  const { storage, indexedDB, now } = targets(given);
  if (readMarker(storage) === undefined) return Promise.resolve();
  return inTurn(async () => {
    const marker = readMarker(storage);
    if (marker === undefined) return;
    const age = now() - marker.since;
    if (age < 0) {
      // The clock was set back. Counting starts again rather than never ending.
      keepDataFor(marker.owner, { storage, now });
      return;
    }
    if (age >= KEPT_OUTBOX_TTL_MS) {
      clearAccountKeys(storage);
      if (await eraseRows(indexedDB, ALL_STORES)) removeMarker(storage);
      return;
    }
    if (age < KEPT_CACHE_TTL_MS) return;
    clearAccountKeys(storage);
    await purgeServiceWorkerCaches();
    const erased = await eraseRows(indexedDB, CACHE_STORES);
    // With no message waiting there is nothing left to keep anything for.
    if (erased && (await countRows(indexedDB, STORE_OUTBOX)) === 0) removeMarker(storage);
  });
}

/** Whether data is being kept for someone who has not signed in again. */
export function hasKeptData(given: KeptTargets = {}): boolean {
  return readMarker(targets(given).storage) !== undefined;
}

/** How many unsent messages are kept; undefined when it cannot be known. */
export function keptUnsentCount(given: KeptTargets = {}): Promise<number | undefined> {
  return countRows(targets(given).indexedDB, STORE_OUTBOX);
}

/**
 * "Not me": erases everything at once. False when the browser did not confirm
 * it. Does nothing when no data is kept any more: another tab may have signed
 * in to it since the question was asked, and that data is in use.
 */
export function eraseKeptData(given: KeptTargets = {}): Promise<boolean> {
  const { storage, indexedDB } = targets(given);
  return inTurn(async () => {
    if (readMarker(storage) === undefined) return true;
    return wipeAccountData({ indexedDB, localStorage: storage });
  });
}
