import { beforeEach, describe, expect, it } from "vitest";

import { FakeMuu } from "../testing/fakeMuu";
import { nodeCrypto, softwareKey } from "../testing/softwareKey";
import {
  beginSignIn,
  exchangeCode,
  readCallback,
  refreshSession,
  registerClient,
  revokeSession,
  SignInError,
  type AppIdentity,
  type ClientRegistration,
  type DeviceTokens,
  type PendingSignIn,
  type SignInTransport,
} from "./authorization";
import { discoverMuu, type MuuServer } from "./discovery";

const APP: AppIdentity = {
  clientName: "Test build",
  softwareId: "test",
  softwareVersion: "1",
  redirectUri: "com.example.app:/oauth/callback",
  deviceName: "Pixel de Ana & co",
  devicePlatform: "android",
};
const ANA = "ana@example.com";

let muu: FakeMuu;
let server: MuuServer;
let waits: number[];
let transport: SignInTransport;

beforeEach(async () => {
  muu = new FakeMuu({ host: "mail.example.com", domains: ["example.com"] });
  waits = [];
  transport = {
    fetchImpl: muu.fetch,
    crypto: nodeCrypto,
    now: () => muu.now,
    pauseImpl: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  };
  const found = await discoverMuu(ANA, { fetchImpl: muu.fetch });
  if (found.status !== "confirm") throw new Error(found.status);
  ({ server } = found);
});

async function toThePage(key = softwareKey()): Promise<{ url: string; pending: PendingSignIn; key: typeof key }> {
  const client = await registerClient(server, APP, transport);
  return { ...beginSignIn(server, client, APP, key, nodeCrypto, ANA), key };
}

async function codeError(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  return error instanceof SignInError ? error.code : String(error);
}

describe("a sign-in, from the address to the session", () => {
  it("works, with the nonce asked for on the way", async () => {
    const { url, pending, key } = await toThePage();
    const query = new URL(url).searchParams;
    expect(query.get("login_hint")).toBe(ANA);
    expect(query.get("device_name")).toBe("Pixel de Ana & co");
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("resource")).toBe("https://mail.example.com/.well-known/jmap");
    // The verifier stays: with it on the way, whoever reads the address has it all.
    expect(url).not.toContain(pending.verifier);

    const back = readCallback(muu.signInAt(url, ANA), pending);
    if (back.kind !== "code") throw new Error(back.kind);
    const tokens = await exchangeCode(pending, back.code, key, transport);
    expect(tokens).toMatchObject({ login: ANA, limited: false, expiresAt: muu.now + 3_600_000 });
    expect(muu.log.filter(({ path }) => path === "/oauth/token")).toHaveLength(2);
    expect(waits).toEqual([]);
  });

  it("asks for a new state and a new verifier every time", async () => {
    const [a, b] = [await toThePage(), await toThePage()];
    expect(a.pending.state).not.toBe(b.pending.state);
    expect(a.pending.verifier).not.toBe(b.pending.verifier);
    expect(a.pending.verifier).toMatch(/^[\w-]{64}$/);
  });
});

describe("what comes back from the browser", () => {
  it("counts only as the answer to this question from this server", async () => {
    const { url, pending } = await toThePage();
    const good = muu.signInAt(url, ANA);
    const state = encodeURIComponent(pending.state);
    for (const bad of [
      good.replace(state, "another"),
      good.replace(/&state=[^&]*/, ""),
      good.replace("mail.example.com", "evil.example.net"),
      good.replace(/&iss=.*/, ""),
      good.replace("com.example.app:/oauth/callback", "com.example.app:/oauth/other"),
      good.replace("com.example.app:", "com.example.app2:"),
      `${good}&state=${state}`,
      good.replace("?", "#"),
      good.replace("code=", "code=%"),
      "",
    ]) {
      expect(readCallback(bad, pending), bad).toEqual({ kind: "notOurs" });
    }
    expect(readCallback(good, pending).kind).toBe("code");
  });

  it("may be a refusal, with a code this app has never heard of", async () => {
    const { url, pending } = await toThePage();
    const back = readCallback(muu.refuseAt(url, "something_new"), pending);
    expect(back).toMatchObject({ kind: "refused", error: { code: "something_new" } });
  });
});

describe("what the server refuses", () => {
  it("arrives with its code", async () => {
    expect(await codeError(registerClient(server, { ...APP, clientName: "Muu" }, transport))).toBe("name_taken");

    const { pending, key } = await toThePage();
    expect(await codeError(exchangeCode(pending, "made-up", key, transport))).toBe("code_invalid");
    muu.forgetClients();
    expect(await codeError(exchangeCode(pending, "made-up", key, transport))).toBe("client_unknown");
  });

  it("says why the mailbox cannot, when it says so", async () => {
    const { pending, key } = await toThePage();
    muu.interrupt.push({
      path: "/oauth/token",
      answer: () =>
        Response.json(
          { error: "invalid_grant", muu_code: "account_unavailable", muu_reason: "too_many_devices" },
          { status: 400 },
        ),
    });
    await expect(exchangeCode(pending, "x", key, transport)).rejects.toMatchObject({
      code: "account_unavailable",
      reason: "too_many_devices",
    });
  });

  it("is a code nobody else can use: not without the key, not without the verifier", async () => {
    const { url, pending } = await toThePage();
    const back = readCallback(muu.signInAt(url, ANA), pending);
    if (back.kind !== "code") throw new Error(back.kind);
    expect(await codeError(exchangeCode(pending, back.code, softwareKey(), transport))).toBe("code_invalid");
    expect(
      await codeError(exchangeCode({ ...pending, verifier: "x".repeat(43) }, back.code, softwareKey(), transport)),
    ).toBe("code_invalid");
  });

  it("does not take a session that is not bound to the key", async () => {
    const { pending, key } = await toThePage();
    muu.interrupt.push({
      path: "/oauth/token",
      answer: () => Response.json({ access_token: "x", token_type: "Bearer", expires_in: 60 }),
    });
    expect(await codeError(exchangeCode(pending, "x", key, transport))).toBe("unknown");
  });
});

describe("a server that is busy", () => {
  const busy = (status: number, headers: Record<string, string> = {}): { path: string; answer: () => Response } => ({
    path: "/oauth/token",
    answer: () => new Response("{}", { status, headers }),
  });

  const offline = { path: "/oauth/token", answer: () => Promise.reject(new TypeError("offline")) };
  const askNonce = (): Response =>
    Response.json({ error: "use_dpop_nonce" }, { status: 400, headers: { "DPoP-Nonce": "t-1" } });

  it("is waited for, and the same code serves", async () => {
    const { url, pending, key } = await toThePage();
    const back = readCallback(muu.signInAt(url, ANA), pending);
    if (back.kind !== "code") throw new Error(back.kind);
    muu.interrupt.push(offline, busy(503), busy(429, { "Retry-After": "2" }));
    expect((await exchangeCode(pending, back.code, key, transport)).login).toBe(ANA);
    expect(waits).toHaveLength(3);
    expect(waits[2]).toBeGreaterThanOrEqual(2000);
  });

  it("is not given a code twice when the answer to it was lost", async () => {
    const { url, pending, key } = await toThePage();
    const back = readCallback(muu.signInAt(url, ANA), pending);
    if (back.kind !== "code") throw new Error(back.kind);
    // The first request, without a nonce, goes through; the second gets lost.
    muu.interrupt.push({ path: "/oauth/token", answer: askNonce }, offline);
    const before = muu.log.length;
    await expect(exchangeCode(pending, back.code, key, transport)).rejects.toMatchObject({ kind: "network" });
    expect(muu.log.length - before).toBe(2);
  });

  it("gets another proof when it did not take the first, once", async () => {
    const { pending, key } = await toThePage();
    const refused = {
      path: "/oauth/token",
      answer: () => Response.json({ error: "invalid_dpop_proof", muu_code: "dpop_invalid" }, { status: 400 }),
    };
    muu.interrupt.push(refused, refused);
    expect(await codeError(exchangeCode(pending, "x", key, transport))).toBe("dpop_invalid");
    expect(new Set(muu.log.slice(-2).map(({ headers }) => headers.DPoP)).size).toBe(2);
  });

  it("is not waited for without end", async () => {
    const { pending, key } = await toThePage();
    muu.interrupt.push(...Array.from({ length: 9 }, () => busy(503)));
    await expect(exchangeCode(pending, "x", key, transport)).rejects.toMatchObject({ kind: "server-error" });
    muu.interrupt.length = 0;
    muu.interrupt.push(busy(429, { "Retry-After": "600" }));
    await expect(exchangeCode(pending, "x", key, transport)).rejects.toMatchObject({
      kind: "rate-limited",
      retryAfterSeconds: 600,
    });
  });
});

describe("refreshing a session", () => {
  async function signedIn(): Promise<{ tokens: DeviceTokens; key: ReturnType<typeof softwareKey>; client: ClientRegistration }> {
    const { url, pending, key } = await toThePage();
    const back = readCallback(muu.signInAt(url, ANA), pending);
    if (back.kind !== "code") throw new Error(back.kind);
    return { tokens: await exchangeCode(pending, back.code, key, transport), key, client: pending.client };
  }

  it("changes both tokens and nothing else", async () => {
    const { tokens, key, client } = await signedIn();
    muu.now += 3_600_000;
    const next = await refreshSession(server, client, tokens, key, transport);
    expect(next.accessToken).not.toBe(tokens.accessToken);
    expect(next.refreshToken).not.toBe(tokens.refreshToken);
    expect(next).toMatchObject({ login: ANA, deviceId: tokens.deviceId, expiresAt: muu.now + 3_600_000 });
  });

  it("asks again with the same token when the answer was lost", async () => {
    const { tokens, key, client } = await signedIn();
    let lost = 0;
    const flaky: typeof fetch = async (input, init) => {
      const answer = await muu.fetch(input, init);
      // The server did its part, and nobody heard.
      if (answer.status === 200 && lost++ < 2) throw new TypeError("offline");
      return answer;
    };
    const next = await refreshSession(server, client, tokens, key, { ...transport, fetchImpl: flaky });
    expect(muu.sessions.get(next.accessToken)?.over).toBeUndefined();
    expect(waits).toHaveLength(2);
  });

  it("tells the end of a session from a mailbox that is suspended", async () => {
    const { tokens, key, client } = await signedIn();
    muu.blocked = "suspended";
    await expect(refreshSession(server, client, tokens, key, transport)).rejects.toMatchObject({
      error: "invalid_grant",
      code: "account_unavailable",
      reason: "suspended",
      wipe: false,
    });
    muu.blocked = undefined;
    muu.endSessions("user_revoked", true);
    await expect(refreshSession(server, client, tokens, key, transport)).rejects.toMatchObject({
      error: "invalid_grant",
      code: "session_revoked",
      reason: "user_revoked",
      wipe: true,
    });
  });
});

describe("leaving", () => {
  it("tells the server when there is somebody to tell, and never fails", async () => {
    const client = await registerClient(server, APP, transport);
    const { revocationEndpoint: _none, ...silent } = server;
    expect(await revokeSession(silent, client, "mrt1_x", transport)).toBe(false);
    expect(await revokeSession(server, client, "mrt1_x", transport)).toBe(true);
    const offline = { ...transport, fetchImpl: () => Promise.reject(new TypeError("offline")) };
    expect(await revokeSession(server, client, "mrt1_x", offline)).toBe(false);
  });
});
