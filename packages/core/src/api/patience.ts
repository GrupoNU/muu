/**
 * Waiting out a server that is busy, instead of giving up on it.
 *
 * After a restart every open client signs in again at once, and the server lets
 * only so many through at a time: the others get a 429 with a short Retry-After
 * (internal/jmaphttp/attempt.go). Nothing is wrong with them. A client that took
 * it for a failure would show an error, or a login form, to somebody who did
 * nothing.
 *
 * Shared by the web app and the mobile one.
 */

import { ApiError } from "./errors";

/** The longest Retry-After a single request waits for by itself. */
const LONGEST_WAIT_S = 10;
/** How many times it does. */
const MOST_WAITS = 3;

/** Bounds of the wait between attempts to open a session. */
const FIRST_PAUSE_S = 2;
const LONGEST_PAUSE_S = 60;

/** Waits, or returns at once when the signal aborts. */
export type Pause = (ms: number, signal?: AbortSignal) => Promise<void>;

export const pause: Pause = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish);
  });

/** Up to half as much again: clients told the same wait must not all return together. */
function spread(seconds: number): number {
  return Math.round(seconds * 1000 * (1 + Math.random() / 2));
}

/**
 * How long a request should wait before it is sent again, or undefined when it
 * should fail now. `waits` is how many times it already did.
 *
 * Sending it again is safe whatever it asked for: this server answers 429 before
 * it does anything.
 */
export function waitBeforeResending(error: ApiError, waits: number): number | undefined {
  const seconds = error.retryAfterSeconds;
  if (error.kind !== "rate-limited" || seconds === undefined) return undefined;
  if (seconds > LONGEST_WAIT_S || waits >= MOST_WAITS) return undefined;
  return spread(Math.max(1, seconds));
}

/** Whether an error says something about the server's moment and nothing about the credential. */
export function isTemporary(error: ApiError): boolean {
  return error.kind === "rate-limited" || error.kind === "server-error" || error.kind === "network";
}

/** How long to wait before trying again to open a session that is still good. */
export function pauseBeforeReopening(error: ApiError, attempts: number): number {
  const seconds = error.retryAfterSeconds ?? FIRST_PAUSE_S * 2 ** Math.min(attempts, 10);
  return spread(Math.min(Math.max(1, seconds), LONGEST_PAUSE_S));
}
