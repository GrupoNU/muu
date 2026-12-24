/**
 * The server's side of an app's sign-in, in memory, as strict as the real one
 * (internal/jmaphttp/oauth_token.go, device.go) about what an app can get
 * wrong: every proof is verified, no proof works twice, a code needs its
 * verifier and its key. For the tests of both `signin/` and the phone app,
 * which puts its own mail behind it ({@link FakeMuuOptions.resource}).
 */

import { createHash, createPublicKey, verify } from "node:crypto";

type Json = Record<string, unknown>;

export interface FakeMuuOptions {
  readonly host: string;
  readonly domains: readonly string[];
  /** Answers a request that proved itself. */
  readonly resource?: typeof fetch;
}

interface Session {
  readonly login: string;
  readonly jkt: string;
  expiresAt: number;
  over?: { reason: string; wipe: boolean } | undefined;
  readonly id: number;
  generation: number;
  /** The next one was seen in use, so this one is dead for good. */
  confirmed: boolean;
  access: string;
}

export interface Exchange {
  readonly path: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("base64url");
const decode = (part = ""): Json => JSON.parse(Buffer.from(part, "base64url").toString()) as Json;

export class FakeMuu {
  readonly issuer: string;
  now = Date.now();
  /** Everything asked, in order. */
  readonly log: Exchange[] = [];
  /** Answers to give before looking at a request to this path; each is used once. */
  readonly interrupt: { path: string; answer: () => Response | Promise<Response> }[] = [];
  /** By access token. A refreshed session is under each of its tokens that still works. */
  readonly sessions = new Map<string, Session>();
  blocked: string | undefined;
  ttlSeconds = 3600;

  private readonly clients = new Set<string>();
  private readonly codes = new Map<string, { query: Map<string, string>; login: string; used?: string }>();
  private readonly seen = new Set<string>();
  private epoch = 1;
  private count = 0;

  constructor(readonly options: FakeMuuOptions) {
    this.issuer = `https://${options.host}`;
  }

  /** From here on, only the next nonce is good. */
  rotateNonce(): void {
    this.epoch += 1;
  }

  /** The registrations it knows stop opening, as after a rotation of its master key. */
  forgetClients(): void {
    this.clients.clear();
  }

  endSessions(reason: string, wipe: boolean): void {
    for (const session of this.sessions.values()) session.over = { reason, wipe };
  }

  /** The person on the page: they typed their password, and the browser is sent back here. */
  signInAt(url: string, login: string): string {
    const at = url.indexOf("?");
    if (url.slice(0, at) !== `${this.issuer}/oauth/authorize`) throw new Error(`not the page: ${url}`);
    const query = readForm(url.slice(at + 1));
    for (const name of ["state", "code_challenge", "dpop_jkt", "resource", "scope"]) {
      if (!query.has(name)) throw new Error(`the page needs ${name}`);
    }
    if (!this.clients.has(query.get("client_id") ?? "")) throw new Error("an unknown client");
    const code = `code-${++this.count}`;
    this.codes.set(code, { query, login });
    return this.sendBack(query, { code });
  }

  refuseAt(url: string, error: string): string {
    return this.sendBack(readForm(url.slice(url.indexOf("?") + 1)), { error });
  }

  private sendBack(query: Map<string, string>, answer: Record<string, string>): string {
    const fields = { ...answer, state: query.get("state") ?? "", iss: this.issuer };
    const encoded = Object.entries(fields).map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
    return `${query.get("redirect_uri") ?? ""}?${encoded.join("&")}`;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!url.startsWith(`${this.issuer}/`)) throw new TypeError("no route to that host");
    if (init?.signal?.aborted === true) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const path = url.slice(this.issuer.length).split("?", 1)[0] ?? "";
    const request: Exchange = {
      path,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === "string" ? init.body : "",
    };
    this.log.push(request);
    const at = this.interrupt.findIndex((item) => item.path === path);
    if (at >= 0) return (this.interrupt.splice(at, 1)[0] as { answer: () => Response | Promise<Response> }).answer();
    switch (path) {
      case "/oauth/discovery":
        return this.discovery(url);
      case "/.well-known/oauth-authorization-server":
        return json(200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/oauth/authorize`,
          token_endpoint: `${this.issuer}/oauth/token`,
          registration_endpoint: `${this.issuer}/oauth/register`,
          revocation_endpoint: `${this.issuer}/oauth/revoke`,
        });
      case "/oauth/register":
        return this.register(request);
      case "/oauth/token":
        return this.token(request);
      case "/oauth/revoke": {
        const session = this.byRefresh(readForm(request.body).get("token") ?? "")?.session;
        if (session) session.over ??= { reason: "user_signed_out", wipe: false };
        return new Response(null, { status: 200 });
      }
      case "/branding":
        return (await this.options.resource?.(url, init)) ?? json(404, {});
      default:
        return this.guarded(url, request, init);
    }
  };

  private discovery(url: string): Response {
    const domain = readForm(url.split("?")[1] ?? "").get("domain") ?? "";
    const here = this.options.domains.includes(domain);
    return json(200, {
      domain,
      status: here ? "here" : "unknown",
      ...(here ? { issuer: this.issuer, jmapSessionUrl: `${this.issuer}/.well-known/jmap` } : {}),
    });
  }

  private register(request: Exchange): Response {
    const asked = JSON.parse(request.body) as Json;
    if (asked.dpop_bound_access_tokens !== true || asked.token_endpoint_auth_method !== "none") {
      return json(400, { error: "invalid_client_metadata", muu_code: "metadata_invalid" });
    }
    if (/muu/i.test(String(asked.client_name))) {
      return json(400, { error: "invalid_client_metadata", muu_code: "name_taken" });
    }
    const clientId = `mc1_${++this.count}`;
    this.clients.add(clientId);
    return json(201, { client_id: clientId, scope: asked.scope });
  }

  private byRefresh(token: string): { session: Session; generation: number } | undefined {
    const [prefix, id, generation] = token.split("_");
    const session = [...this.sessions.values()].find((one) => String(one.id) === id);
    return prefix === "mrt1" && session ? { session, generation: Number(generation) } : undefined;
  }

  /** Rules R0 to R5 of docs/specs/L2-device-sessions.md §5.8, without the clock. */
  private refresh(
    form: Map<string, string>,
    jkt: string,
    refuse: (error: string, muuCode?: string, more?: Json) => Response,
  ): Response {
    const found = this.byRefresh(form.get("refresh_token") ?? "");
    if (found === undefined || found.generation > found.session.generation) {
      return refuse("invalid_grant", "token_invalid");
    }
    const { session, generation } = found;
    if (session.jkt !== jkt) return refuse("invalid_dpop_proof", "dpop_key_mismatch");
    if (session.over !== undefined) {
      const { reason, wipe } = session.over;
      return refuse("invalid_grant", "session_revoked", { muu_reason: reason, muu_wipe: wipe });
    }
    if (this.blocked !== undefined) return refuse("invalid_grant", "account_unavailable", { muu_reason: this.blocked });
    const lost = generation === session.generation - 1 && !session.confirmed;
    if (generation < session.generation && !lost) {
      session.over = { reason: "refresh_reuse", wipe: false };
      return refuse("invalid_grant", "refresh_reuse");
    }
    // A repeated request gets the same refresh token and annuls the access
    // token whose answer was lost.
    if (lost) this.sessions.delete(session.access);
    else {
      session.generation += 1;
      session.confirmed = false;
    }
    session.access = `mat1_${++this.count}`;
    session.expiresAt = this.now + this.ttlSeconds * 1000;
    this.sessions.set(session.access, session);
    return json(200, {
      token_type: "DPoP",
      access_token: session.access,
      expires_in: this.ttlSeconds,
      refresh_token: `mrt1_${session.id}_${session.generation}`,
      scope: "",
    });
  }

  private token(request: Exchange): Response {
    const refuse = (error: string, muuCode?: string, more: Json = {}): Response =>
      json(400, { error, ...(muuCode === undefined ? {} : { muu_code: muuCode }), ...more }, { "DPoP-Nonce": this.nonce("t") });
    const form = readForm(request.body);
    if (!this.clients.has(form.get("client_id") ?? "")) return refuse("invalid_client", "client_unknown");
    const proof = this.check(request, this.nonce("t"));
    if (typeof proof === "string") return refuse(proof === "nonce" ? "use_dpop_nonce" : "invalid_dpop_proof");
    if (form.get("grant_type") === "refresh_token") return this.refresh(form, proof.jkt, refuse);
    const known = this.codes.get(form.get("code") ?? "");
    if (
      known?.query.get("code_challenge") !== sha256(form.get("code_verifier") ?? "") ||
      known.query.get("redirect_uri") !== form.get("redirect_uri") ||
      known.query.get("client_id") !== form.get("client_id") ||
      known.query.get("dpop_jkt") !== proof.jkt
    ) {
      return refuse("invalid_grant", "code_invalid");
    }
    if (known.used !== undefined) {
      const session = this.sessions.get(known.used);
      if (session) session.over = { reason: "code_reuse", wipe: false };
      return refuse("invalid_grant", "code_invalid");
    }
    const id = ++this.count;
    const access = `mat1_${id}`;
    known.used = access;
    this.sessions.set(access, {
      login: known.login,
      jkt: proof.jkt,
      expiresAt: this.now + this.ttlSeconds * 1000,
      id,
      generation: 0,
      confirmed: true,
      access,
    });
    return json(200, {
      token_type: "DPoP",
      access_token: access,
      expires_in: this.ttlSeconds,
      refresh_token: `mrt1_${id}_0`,
      scope: known.query.get("scope"),
      muu_device_id: `dv_${this.count}`,
      muu_login: known.login,
      muu_limited: false,
      muu_jmap_session: `${this.issuer}/.well-known/jmap`,
    });
  }

  private async guarded(url: string, request: Exchange, init: RequestInit | undefined): Promise<Response> {
    const refuse = (status: number, body: Json): Response =>
      json(status, { type: "about:blank", status, ...body }, { "DPoP-Nonce": this.nonce("r") });
    const [scheme, token = ""] = (request.headers.Authorization ?? "").split(" ");
    const session = this.sessions.get(token);
    if (scheme !== "DPoP" || session === undefined) return refuse(401, { code: "tokenInvalid" });
    if (session.over !== undefined) return refuse(401, { code: "sessionRevoked", ...session.over });
    if (session.expiresAt <= this.now) return refuse(401, { code: "tokenExpired" });
    const proof = this.check(request, this.nonce("r"), token);
    if (proof === "nonce") return refuse(401, { code: "dpopNonce" });
    if (typeof proof === "string") return refuse(401, { code: "dpopInvalid", detail: proof });
    if (proof.jkt !== session.jkt) return refuse(401, { code: "tokenInvalid" });
    if (this.blocked !== undefined) return refuse(403, { code: this.blocked });
    if (token === session.access) session.confirmed = true;
    return (await this.options.resource?.(url, init)) ?? json(200, {}, { "DPoP-Nonce": this.nonce("r") });
  }

  private nonce(whose: "t" | "r"): string {
    return `${whose}-${this.epoch}`;
  }

  /** What is wrong with a proof, or whose it is. */
  private check(request: Exchange, nonce: string, token?: string): string | { jkt: string } {
    const [head, claims, signature] = (request.headers.DPoP ?? "").split(".");
    if (head === undefined || claims === undefined || signature === undefined) return "missing";
    const { typ, alg, jwk } = decode(head) as { typ: string; alg: string; jwk: Record<string, string> };
    if (typ !== "dpop+jwt" || alg !== "ES256" || "d" in jwk) return "header";
    const key = createPublicKey({ key: jwk, format: "jwk" });
    const signed = Buffer.from(`${head}.${claims}`);
    if (!verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))) {
      return "signature";
    }
    const said = decode(claims);
    if (said.htm !== request.method || said.htu !== this.issuer + request.path) return "address";
    if (token !== undefined && said.ath !== sha256(token)) return "token";
    if (said.nonce !== nonce) return "nonce";
    if (typeof said.jti !== "string" || said.jti.length < 16 || this.seen.has(said.jti)) return "replay";
    this.seen.add(said.jti);
    return { jkt: sha256(`{"crv":"P-256","kty":"EC","x":"${jwk.x ?? ""}","y":"${jwk.y ?? ""}"}`) };
  }
}

function readForm(encoded: string): Map<string, string> {
  return new Map(
    encoded.split("&").map((pair) => {
      const [name = "", value = ""] = pair.split("=");
      return [decodeURIComponent(name), decodeURIComponent(value)] as const;
    }),
  );
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}
