import { fetch as expoFetch } from "expo/fetch";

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

export const platformFetch: Fetch = standardErrors(expoFetch);
