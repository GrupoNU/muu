/**
 * The requests of a signed-in phone (docs/specs/app-sign-in-contract.md): the
 * access token, and a proof signed for that request alone.
 *
 * It is a `fetch`, so everything above it, the JMAP client included, stays as
 * it is. What belongs to the session and not to a request is handled here and
 * announced once:
 *
 *   - a nonce asked for: the request is repeated with it, once;
 *   - an expired token: renewed, if the app can ({@link TokenSource}), once;
 *   - a session that is over: {@link DeviceFetchOptions.onOver}, with the reason
 *     and whether this phone was told to erase;
 *   - a mailbox that cannot be used now (suspended, disabled…): `onBlocked`.
 *
 * Those answers become the ApiError a caller already handles. A busy server
 * (429, 503) passes through: waiting is JmapClient's and patience.ts's.
 */

import { ApiError } from "../api/errors";
import { createProof, type DeviceCrypto, type DeviceKey } from "./proof";

/** Where the access token comes from. Renewing it is the only part that will change with refresh tokens. */
export interface TokenSource {
  current(): Promise<string>;
  /**
   * A new token to use instead of `refused`, or undefined when there is no way
   * to get one: then the person has to sign in again. Throws an ApiError when it
   * could not be asked, which ends nothing.
   */
  renew(refused: string): Promise<string | undefined>;
}

/** A session that ended. `reason` is the server's code; new ones may appear. */
export interface SessionOver {
  readonly reason: string;
  /** Erase everything this sign-in left on the phone. Only ever true when the server said so. */
  readonly wipe: boolean;
}

/** The reason when the token died of old age and could not be renewed. The server never sends it. */
export const EXPIRED_HERE = "expired";

export interface DeviceFetchOptions {
  /** `https://<host>`: the server that gave the token, and the only one that ever gets it. */
  readonly issuer: string;
  readonly key: DeviceKey;
  readonly crypto: DeviceCrypto;
  readonly tokens: TokenSource;
  readonly fetchImpl: typeof fetch;
  readonly now?: () => number;
  readonly onOver?: (over: SessionOver) => void;
  /** The mailbox cannot be used, though the session is good. The server's `code`. */
  readonly onBlocked?: (code: string) => void;
  /** This phone's clock is too far from the server's to prove anything. */
  readonly onClockSkew?: () => void;
  /** The server took a request. */
  readonly onAccepted?: () => void;
}

/** Refusals of the account and not of the request (spec §6.3). */
const ACCOUNT_CODES = new Set(["suspended", "disabled", "notProvisioned", "wrongHost", "deleting", "credentialRevoked"]);

export function deviceFetch(options: DeviceFetchOptions): typeof fetch {
  const { issuer, key, crypto, tokens, fetchImpl, now = Date.now } = options;
  let nonce: string | undefined;

  const over = (state: SessionOver): ApiError => {
    options.onOver?.(state);
    return new ApiError("invalid-credentials", `The session is over: ${state.reason}`, { status: 401 });
  };

  return async (input, init = {}) => {
    // Text in this package; an app's own types allow a URL object too.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion
    const url = String(input);
    // Never a token to anywhere else, whatever address an answer suggested.
    if (!url.startsWith(`${issuer}/`)) {
      throw new ApiError("unknown", "The address is not on the server of this session.");
    }
    const method = init.method ?? "GET";
    let token = await tokens.current();
    let renewed = false;
    // A nonce asked for, or a proof not taken: each gets one more try.
    const repeated = new Set<string>();
    for (;;) {
      const proof = await createProof(key, crypto, { method, url, nonce, accessToken: token, now: now() });
      const response = await fetchImpl(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          Authorization: `DPoP ${token}`,
          DPoP: proof,
        },
        credentials: "omit",
        redirect: "manual",
      });
      nonce = response.headers.get("DPoP-Nonce") ?? nonce;
      const { status } = response;
      if (status >= 300 && status < 400) {
        throw new ApiError("server-error", "The server answered with a redirect.", { status });
      }
      if (status !== 401 && status !== 403) {
        if (status < 400) options.onAccepted?.();
        return response;
      }

      const said = await readObject(response);
      const code = typeof said.code === "string" ? said.code : "";
      if (status === 403) {
        if (ACCOUNT_CODES.has(code)) options.onBlocked?.(code);
        // Not the session's end: a scope this sign-in lacks, or something new.
        throw new ApiError(ACCOUNT_CODES.has(code) ? "not-provisioned" : "unknown", code || "HTTP 403", { status });
      }
      switch (code) {
        case "dpopNonce":
        case "dpopInvalid":
          if (!repeated.has(code)) {
            repeated.add(code);
            continue;
          }
          // The proof, not the token: nothing the person can sign in out of.
          throw new ApiError("server-error", `The server does not take the proof: ${code}`, { status });
        case "sessionRevoked":
          throw over({
            reason: typeof said.reason === "string" ? said.reason : "unknown",
            wipe: said.wipe === true,
          });
        case "clockSkew":
          options.onClockSkew?.();
          throw new ApiError("unknown", "This phone's clock is wrong.", { status });
        default: {
          // Expired, unrecognized, or a code this app does not know.
          const next = renewed ? undefined : await tokens.renew(token);
          if (next === undefined) throw over({ reason: EXPIRED_HERE, wipe: false });
          token = next;
          renewed = true;
          repeated.clear();
        }
      }
    }
  };
}

async function readObject(response: Response): Promise<Readonly<Record<string, unknown>>> {
  const body: unknown = await response.json().catch(() => undefined);
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}
