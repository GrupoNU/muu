/**
 * Signing in to a Muu from an app (docs/specs/app-sign-in-contract.md): OAuth
 * 2.0 for native apps with PKCE and a key of the phone's.
 *
 *   1. {@link registerClient}: the app introduces itself. Kept per server.
 *   2. {@link beginSignIn}: the address of the server's own page, which the
 *      system's browser sheet opens. The password is typed there. The app never
 *      sees it and has nowhere to put it.
 *   3. {@link readCallback}: the browser comes back. Any app can send that
 *      address, so only the answer to this very question, from this very
 *      server, counts.
 *   4. {@link exchangeCode}: the code for a session.
 *   5. {@link refreshSession}: the next hour of it, and {@link revokeSession}.
 *
 * What the server refuses arrives as a {@link SignInError} with its code. An
 * installed app will meet codes newer than itself: read them with a default.
 */

import { ApiError, apiErrorFromThrown } from "../api/errors";
import { pause, pauseBeforeReopening, waitBeforeResending, type Pause } from "../api/patience";
import type { MuuServer } from "./discovery";
import { createProof, thumbprint, type DeviceCrypto, type DeviceKey } from "./proof";

const NS = "https://github.com/GrupoNU/muu/ns/scope/";
/** What the official app asks for (spec §5.11). The server grants what it knows. */
export const APP_SCOPES = ["urn:ietf:params:oauth:scope:mail", `${NS}devices`, `${NS}push`] as const;

/** How the app introduces itself. Nothing here is proof of who it is, and the server says so. */
export interface AppIdentity {
  readonly clientName: string;
  readonly softwareId: string;
  readonly softwareVersion: string;
  /** A private-use scheme equal to the app's id: `com.example.app:/oauth/callback`. */
  readonly redirectUri: string;
  /** Shown on the page, so that the person recognizes their own phone. */
  readonly deviceName: string;
  readonly devicePlatform: "android" | "ios";
}

/** A registration. Opaque and not secret; it serves every sign-in at that server. */
export interface ClientRegistration {
  readonly clientId: string;
  /** What the server accepted, which is what may be asked for. */
  readonly scope: string;
}

/** What has to survive until the browser comes back, even if the system closes the app meanwhile. */
export interface PendingSignIn {
  readonly server: MuuServer;
  readonly client: ClientRegistration;
  readonly redirectUri: string;
  readonly state: string;
  readonly verifier: string;
}

/** A session on one server (spec §5.7). Which accounts it opens is in the JMAP session, not here. */
export interface DeviceTokens {
  readonly accessToken: string;
  /** Milliseconds. */
  readonly expiresAt: number;
  readonly refreshToken: string | undefined;
  readonly scope: string;
  readonly deviceId: string;
  /** The address that signed in, to show. */
  readonly login: string;
  /** A session with less time and fewer powers (spec §5.19). */
  readonly limited: boolean;
}

/** The server said no. `code` is its `muu_code`, or the standard's when it sent none (§6.3). */
export class SignInError extends Error {
  constructor(
    readonly code: string,
    /** Why this mailbox cannot, or why the session ended. */
    readonly reason?: string,
    /** The standard's own error. Only `invalid_grant` says anything final about a session. */
    readonly error: string = code,
    /** The server orders this phone to erase what it keeps of the session. */
    readonly wipe = false,
  ) {
    super(reason === undefined ? code : `${code} (${reason})`);
    this.name = "SignInError";
  }
}

export interface SignInTransport {
  readonly fetchImpl: typeof fetch;
  readonly crypto: DeviceCrypto;
  readonly pauseImpl?: Pause;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

type Json = Readonly<Record<string, unknown>>;

/** How many times a busy or unreachable server is asked again before saying so. */
const MOST_RETRIES = 3;

interface Reply {
  readonly status: number;
  readonly json: Json;
  readonly nonce: string | undefined;
}

/** Posts, waiting out a server that is busy. Throws an ApiError when it stays that way. */
async function post(
  url: string,
  contentType: string,
  body: string,
  headers: () => Promise<Readonly<Record<string, string>>>,
  transport: SignInTransport,
  /** Whether it may be sent again when it is not known if it arrived. */
  repeatable = true,
): Promise<Reply> {
  const { fetchImpl, pauseImpl = pause, signal } = transport;
  for (let tries = 0; ; tries += 1) {
    let error: ApiError;
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": contentType, Accept: "application/json", ...(await headers()) },
        body,
        credentials: "omit",
        // A code never goes anywhere but to the address the server gave.
        redirect: "manual",
        signal: signal ?? null,
      });
      const { status } = response;
      const read: unknown = await response.json().catch(() => undefined);
      const json = typeof read === "object" && read !== null ? (read as Json) : {};
      if (status !== 429 && status < 500) {
        return { status, json, nonce: response.headers.get("DPoP-Nonce") ?? undefined };
      }
      const seconds = Number.parseInt(response.headers.get("Retry-After") ?? "", 10);
      error = new ApiError(status === 429 ? "rate-limited" : "server-error", `HTTP ${status}`, {
        status,
        ...(Number.isFinite(seconds) ? { retryAfterSeconds: seconds } : {}),
      });
    } catch (thrown) {
      error = apiErrorFromThrown(thrown);
    }
    const wait =
      error.kind === "rate-limited"
        ? waitBeforeResending(error, tries)
        : (error.kind === "server-error" || (error.kind === "network" && repeatable)) && tries < MOST_RETRIES
          ? pauseBeforeReopening(error, tries)
          : undefined;
    if (wait === undefined) throw error;
    await pauseImpl(wait, signal);
    if (signal?.aborted === true) throw new ApiError("aborted", "The sign-in was cancelled.");
  }
}

const text = (json: Json, name: string): string | undefined => {
  const value = json[name];
  return typeof value === "string" && value !== "" ? value : undefined;
};

function refusal(json: Json): SignInError {
  const error = text(json, "error") ?? "unknown";
  return new SignInError(text(json, "muu_code") ?? error, text(json, "muu_reason"), error, json.muu_wipe === true);
}

/** RFC 7591. Open: a server has no list of apps it knows. */
export async function registerClient(
  server: MuuServer,
  app: AppIdentity,
  transport: SignInTransport,
): Promise<ClientRegistration> {
  const scope = APP_SCOPES.join(" ");
  const { status, json } = await post(
    server.registrationEndpoint,
    "application/json",
    JSON.stringify({
      client_name: app.clientName,
      software_id: app.softwareId,
      software_version: app.softwareVersion,
      redirect_uris: [app.redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope,
      dpop_bound_access_tokens: true,
    }),
    () => Promise.resolve({}),
    transport,
  );
  const clientId = text(json, "client_id");
  if (status !== 201 || clientId === undefined) throw refusal(json);
  return { clientId, scope: text(json, "scope") ?? scope };
}

const encodeForm = (fields: Readonly<Record<string, string>>): string =>
  Object.entries(fields)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");

/** The page to open, and what to keep until it answers. */
export function beginSignIn(
  server: MuuServer,
  client: ClientRegistration,
  app: AppIdentity,
  key: Pick<DeviceKey, "x" | "y">,
  crypto: DeviceCrypto,
  address: string,
): { readonly url: string; readonly pending: PendingSignIn } {
  const state = crypto.random(24);
  const verifier = crypto.random(48);
  const query = encodeForm({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: app.redirectUri,
    scope: client.scope,
    state,
    resource: server.jmapSessionUrl,
    code_challenge: crypto.sha256(verifier),
    code_challenge_method: "S256",
    // The code is good only for whoever holds this key.
    dpop_jkt: thumbprint(key, crypto),
    login_hint: address,
    device_name: app.deviceName,
    device_platform: app.devicePlatform,
  });
  return {
    url: `${server.authorizationEndpoint}?${query}`,
    pending: { server, client, redirectUri: app.redirectUri, state, verifier },
  };
}

export type Callback =
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "refused"; readonly error: SignInError }
  /** Not an answer to this question: another app's, or an old one. Ignore it. */
  | { readonly kind: "notOurs" };

/** What a returning address says. It is written by hand: a phone's URL class is not the web's. */
export function readCallback(url: string, pending: PendingSignIn): Callback {
  const [place, query = ""] = (url.split("#", 1)[0] ?? "").split("?", 2);
  if (place !== pending.redirectUri) return { kind: "notOurs" };
  const fields = new Map<string, string>();
  for (const pair of query.split("&")) {
    const at = pair.indexOf("=");
    if (at < 0) continue;
    try {
      const [name, value] = [pair.slice(0, at), pair.slice(at + 1)].map((part) =>
        decodeURIComponent(part.replace(/\+/g, " ")),
      );
      // A parameter twice is not something our server says.
      if (name === undefined || value === undefined || fields.has(name)) return { kind: "notOurs" };
      fields.set(name, value);
    } catch {
      return { kind: "notOurs" };
    }
  }
  // Both, always: `iss` is what stops one server from passing its answer off as
  // another's (RFC 9207 §2.4).
  if (fields.get("state") !== pending.state || fields.get("iss") !== pending.server.issuer) {
    return { kind: "notOurs" };
  }
  const code = fields.get("code");
  if (code !== undefined && code !== "") return { kind: "code", code };
  return { kind: "refused", error: new SignInError(fields.get("error") ?? "unknown") };
}

/**
 * One request to the token endpoint, with its proofs. The first is told to
 * repeat with a nonce: that is not an error.
 */
async function askToken(
  server: MuuServer,
  fields: Readonly<Record<string, string>>,
  key: DeviceKey,
  transport: SignInTransport,
  /** What it carries can be presented twice. */
  repeatable: boolean,
): Promise<Json> {
  const { crypto, now = Date.now } = transport;
  const body = encodeForm(fields);
  let nonce: string | undefined;
  const repeated = new Set<string>();
  for (;;) {
    const reply = await post(
      server.tokenEndpoint,
      "application/x-www-form-urlencoded",
      body,
      // Signed again for each attempt: a proof is good once.
      async () => ({
        DPoP: await createProof(key, crypto, { method: "POST", url: server.tokenEndpoint, nonce, now: now() }),
      }),
      transport,
      // Without a nonce the server does not look at what it carries yet.
      repeatable || nonce === undefined,
    );
    nonce = reply.nonce ?? nonce;
    // Each may happen once, and neither is a failure: a nonce to repeat with,
    // and a proof that got there too late or by another way than it was sent.
    const why = reply.json.muu_code === "dpop_invalid" ? "proof" : reply.json.error;
    if ((why === "use_dpop_nonce" || why === "proof") && !repeated.has(why)) {
      repeated.add(why);
      continue;
    }
    if (reply.status !== 200) throw refusal(reply.json);
    return reply.json;
  }
}

/**
 * The code for a session. If its answer is lost the person starts again: the
 * code may be spent, and presenting it twice ends the session of the first time.
 */
export async function exchangeCode(
  pending: PendingSignIn,
  code: string,
  key: DeviceKey,
  transport: SignInTransport,
): Promise<DeviceTokens> {
  const { server, client } = pending;
  const fields = {
    grant_type: "authorization_code",
    code,
    code_verifier: pending.verifier,
    client_id: client.clientId,
    redirect_uri: pending.redirectUri,
    resource: server.jmapSessionUrl,
  };
  return readTokens(await askToken(server, fields, key, transport, false), (transport.now ?? Date.now)());
}

/**
 * The next access token of a session, and the refresh token that goes with it.
 *
 * When there is no answer, the same refresh token is sent again, as many times
 * as it takes: the server gives the same answer. What comes back has to be
 * stored BEFORE its access token is used for anything, and only one of these may
 * be under way for a session: the server takes an old refresh token that turns
 * up later for a thief's (contract §4).
 */
export async function refreshSession(
  server: MuuServer,
  client: ClientRegistration,
  held: DeviceTokens,
  key: DeviceKey,
  transport: SignInTransport,
): Promise<DeviceTokens> {
  if (held.refreshToken === undefined) throw new SignInError("no_refresh_token");
  const fields = { grant_type: "refresh_token", refresh_token: held.refreshToken, client_id: client.clientId };
  const next = readTokens(await askToken(server, fields, key, transport, true), (transport.now ?? Date.now)());
  // Only the tokens change; an answer without a refresh token leaves the one there is.
  return {
    ...held,
    accessToken: next.accessToken,
    expiresAt: next.expiresAt,
    refreshToken: next.refreshToken ?? held.refreshToken,
    scope: next.scope || held.scope,
  };
}

/** A successful answer of the token endpoint. */
export function readTokens(json: Json, now: number): DeviceTokens {
  const accessToken = text(json, "access_token");
  // Anything but a token bound to the key is not the session that was asked for.
  if (accessToken === undefined || text(json, "token_type")?.toLowerCase() !== "dpop") {
    throw new SignInError("unknown");
  }
  const seconds = typeof json.expires_in === "number" ? json.expires_in : 0;
  return {
    accessToken,
    expiresAt: now + seconds * 1000,
    refreshToken: text(json, "refresh_token"),
    scope: text(json, "scope") ?? "",
    deviceId: text(json, "muu_device_id") ?? "",
    login: text(json, "muu_login") ?? "",
    limited: json.muu_limited === true,
  };
}

/**
 * Tells the server the app is leaving (RFC 7009). It needs no key, so it can be
 * said after everything else was erased, and again until the answer is yes.
 * False when the server does not offer it or has not taken it yet.
 */
export async function revokeSession(
  server: MuuServer,
  client: ClientRegistration,
  refreshToken: string,
  transport: SignInTransport,
): Promise<boolean> {
  if (server.revocationEndpoint === undefined) return false;
  try {
    const { status } = await post(
      server.revocationEndpoint,
      "application/x-www-form-urlencoded",
      encodeForm({ token: refreshToken, token_type_hint: "refresh_token", client_id: client.clientId }),
      () => Promise.resolve({}),
      transport,
    );
    return status === 200;
  } catch {
    return false;
  }
}
