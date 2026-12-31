import { wire } from "./wire";

type Fetch = typeof fetch;

/** The address of a request, however it was given. */
export const addressOf = (input: Parameters<Fetch>[0]): string =>
  input instanceof Request ? input.url : input.toString();

/**
 * Expo's fetch, failing the way @muu/core expects a fetch to fail.
 *
 * The standard rejects with a TypeError when the server cannot be reached and
 * with an AbortError when the request was cancelled, and the core tells
 * "offline" from every other error by that. Expo's rejects with its own error
 * for both. Without this, being offline shows as an unknown failure.
 */
export function standardErrors(fetchImpl: Fetch): Fetch {
  return async (input, init) => {
    try {
      return await fetchImpl(input, init);
    } catch (error) {
      if (init?.signal?.aborted === true) {
        const aborted = new Error("The request was cancelled.", { cause: error });
        aborted.name = "AbortError";
        throw aborted;
      }
      if (error instanceof TypeError) throw error;
      throw new TypeError("The server could not be reached.", { cause: error });
    }
  };
}

/** Enough for the longest answer over the worst network, and for a message of several megabytes on its way. */
const PATIENCE_MS = 90_000;

/**
 * Gives up on a question nobody answers. A connection that died without a word,
 * as when a phone changes networks, leaves the request waiting for ever, and with
 * it whatever comes next: a message would say "sending" until the app is closed.
 *
 * Only for what is asked with a body, which is every JMAP request: a file or an
 * event stream takes as long as it takes.
 */
export function impatient(fetchImpl: Fetch, ms = PATIENCE_MS): Fetch {
  return async (input, init) => {
    if (init?.method !== "POST") return fetchImpl(input, init);
    const { signal } = init;
    const mine = new AbortController();
    const pass = (): void => {
      mine.abort();
    };
    if (signal?.aborted === true) pass();
    signal?.addEventListener("abort", pass);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      mine.abort();
    }, ms);
    try {
      return await fetchImpl(input, { ...init, signal: mine.signal });
    } catch (error) {
      if (late) throw new TypeError("The server did not answer.", { cause: error });
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", pass);
    }
  };
}

/**
 * Nothing of what is asked stays in the cache of the system's HTTP library: it is a folder of
 * files in clear, that nothing of the app erases. A Muu says so in its own answers. Another
 * server may not, and what it says of a session has the person's address.
 */
export function unstored(fetchImpl: Fetch): Fetch {
  return (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    return fetchImpl(input, { ...init, headers: { ...headers, "cache-control": "no-store" } });
  };
}

export const platformFetch: Fetch = unstored(impatient(standardErrors(wire)));
