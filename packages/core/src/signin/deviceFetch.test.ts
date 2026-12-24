import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api/errors";
import { JmapClient } from "../api/jmap";
import { FakeMuu } from "../testing/fakeMuu";
import { nodeCrypto, softwareKey } from "../testing/softwareKey";
import { beginSignIn, exchangeCode, readCallback, registerClient } from "./authorization";
import { deviceFetch, type DeviceFetchOptions } from "./deviceFetch";
import type { MuuServer } from "./discovery";

const HOST = "https://mail.example.com";
const SERVER: MuuServer = {
  host: "mail.example.com",
  issuer: HOST,
  jmapSessionUrl: `${HOST}/.well-known/jmap`,
  authorizationEndpoint: `${HOST}/oauth/authorize`,
  tokenEndpoint: `${HOST}/oauth/token`,
  registrationEndpoint: `${HOST}/oauth/register`,
};

let muu: FakeMuu;
let options: DeviceFetchOptions;
let request: typeof fetch;
const events = { onOver: vi.fn(), onBlocked: vi.fn(), onClockSkew: vi.fn(), onAccepted: vi.fn() };
const renew = vi.fn<(refused: string) => Promise<string>>();

/** Signs in for real against the fake, with a key of its own. */
async function session(key = softwareKey()): Promise<string> {
  const app = {
    clientName: "Test build",
    softwareId: "t",
    softwareVersion: "1",
    redirectUri: "com.example.app:/cb",
    deviceName: "Pixel",
    devicePlatform: "android",
  } as const;
  const transport = { fetchImpl: muu.fetch, crypto: nodeCrypto, now: () => muu.now };
  const client = await registerClient(SERVER, app, transport);
  const { url, pending } = beginSignIn(SERVER, client, app, key, nodeCrypto, "ana@example.com");
  const back = readCallback(muu.signInAt(url, "ana@example.com"), pending);
  if (back.kind !== "code") throw new Error(back.kind);
  return (await exchangeCode(pending, back.code, key, transport)).accessToken;
}

beforeEach(async () => {
  vi.resetAllMocks();
  muu = new FakeMuu({ host: "mail.example.com", domains: [] });
  const key = softwareKey();
  const token = await session(key);
  options = {
    issuer: HOST,
    key,
    crypto: nodeCrypto,
    tokens: { current: () => Promise.resolve(token), renew },
    fetchImpl: muu.fetch,
    now: () => muu.now,
    ...events,
  };
  request = deviceFetch(options);
  muu.log.length = 0;
});

const get = (path = "/jmap/x"): Promise<Response> => request(HOST + path);

describe("a request of a signed-in phone", () => {
  it("proves itself, and repeats once when it is asked for a nonce", async () => {
    expect((await get("/jmap/x?types=*")).status).toBe(200);
    expect(muu.log).toHaveLength(2);
    // The nonce is kept, and every request signs a proof of its own.
    expect((await get()).status).toBe(200);
    expect(muu.log).toHaveLength(3);
    muu.rotateNonce();
    await Promise.all([get(), get(), get()]);
    expect(events.onOver).not.toHaveBeenCalled();
    expect(events.onAccepted).toHaveBeenCalledTimes(5);
  });

  it("works under the JMAP client, which adds nothing of its own", async () => {
    const client = new JmapClient(undefined, { baseUrl: HOST, fetchImpl: request });
    await client.fetchSession();
    await client.call([["Core/echo", {}, "a"]]);
    expect(muu.log.at(-1)).toMatchObject({ path: "/jmap/api", method: "POST" });
    expect(muu.log.at(-1)?.headers["Content-Type"]).toBe("application/json");
  });

  it("never takes its token anywhere else", async () => {
    for (const url of [
      "https://evil.example.net/jmap/api",
      "https://mail.example.com.evil.example.net/",
      "http://mail.example.com/",
      "/jmap/api",
    ]) {
      await expect(request(url)).rejects.toMatchObject({ kind: "unknown" });
    }
    expect(muu.log).toHaveLength(0);
    // Nor after a redirect: it does not follow any.
    muu.interrupt.push({
      path: "/jmap/x",
      answer: () => new Response(null, { status: 302, headers: { Location: "https://evil.example.net/" } }),
    });
    await expect(get()).rejects.toMatchObject({ kind: "server-error" });
    expect(muu.log).toHaveLength(1);
  });

  it("leaves a busy server to whoever knows how to wait", async () => {
    muu.interrupt.push({ path: "/jmap/x", answer: () => new Response("{}", { status: 503 }) });
    expect((await get()).status).toBe(503);
    expect(events.onAccepted).not.toHaveBeenCalled();
  });

  it("does not take being offline for the end of anything", async () => {
    muu.interrupt.push({ path: "/jmap/x", answer: () => Promise.reject(new TypeError("offline")) });
    await expect(get()).rejects.toBeInstanceOf(TypeError);
    expect(events.onOver).not.toHaveBeenCalled();
  });
});

describe("a session that is over", () => {
  it("is announced with its reason, and erases only when told to", async () => {
    muu.endSessions("admin_revoked", false);
    await expect(get()).rejects.toMatchObject({ kind: "invalid-credentials" });
    expect(events.onOver).toHaveBeenLastCalledWith({ reason: "admin_revoked", wipe: false });
    muu.endSessions("a_reason_from_the_future", true);
    await expect(get()).rejects.toThrow();
    expect(events.onOver).toHaveBeenLastCalledWith({ reason: "a_reason_from_the_future", wipe: true });
    expect(renew).not.toHaveBeenCalled();
  });

  it("does not erase for a wipe that is not exactly true", async () => {
    muu.interrupt.push({
      path: "/jmap/x",
      answer: () => Response.json({ code: "sessionRevoked", reason: "user_revoked", wipe: "true" }, { status: 401 }),
    });
    await expect(get()).rejects.toThrow();
    expect(events.onOver).toHaveBeenCalledWith({ reason: "user_revoked", wipe: false });
  });
});

describe("an access token that expired", () => {
  const expired = (): { path: string; answer: () => Response } => ({
    path: "/jmap/x",
    answer: () => Response.json({ code: "tokenExpired" }, { status: 401 }),
  });

  it("is renewed once, and the request goes on", async () => {
    const fresh = await session(options.key);
    renew.mockResolvedValue(fresh);
    muu.interrupt.push(expired());
    expect((await get()).status).toBe(200);
    expect(muu.log.at(-1)?.headers.Authorization).toBe(`DPoP ${fresh}`);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("is not asked for forever, and does not end the session by itself", async () => {
    renew.mockResolvedValue("mat1_nobody");
    muu.interrupt.push(expired());
    await expect(get()).rejects.toMatchObject({ kind: "server-error" });
    expect(renew).toHaveBeenCalledTimes(1);
    renew.mockRejectedValue(new ApiError("invalid-credentials", "ended elsewhere"));
    muu.interrupt.push(expired());
    await expect(get()).rejects.toMatchObject({ kind: "invalid-credentials" });
    expect(events.onOver).not.toHaveBeenCalled();
  });

  it("ends nothing when the server could not be asked", async () => {
    renew.mockRejectedValue(new TypeError("offline"));
    muu.interrupt.push(expired());
    await expect(get()).rejects.toBeInstanceOf(TypeError);
    expect(events.onOver).not.toHaveBeenCalled();
  });
});

describe("other refusals", () => {
  it("a mailbox that is suspended is not a session that ended", async () => {
    muu.blocked = "suspended";
    await expect(get()).rejects.toMatchObject({ kind: "not-provisioned", status: 403 });
    expect(events.onBlocked).toHaveBeenCalledWith("suspended");
    expect(events.onOver).not.toHaveBeenCalled();
  });

  it("a missing scope says nothing about the mailbox", async () => {
    muu.blocked = "insufficientScope";
    await expect(get()).rejects.toMatchObject({ kind: "unknown", status: 403 });
    expect(events.onBlocked).not.toHaveBeenCalled();
  });

  it("a wrong clock is the phone's, and it is said", async () => {
    muu.interrupt.push({ path: "/jmap/x", answer: () => Response.json({ code: "clockSkew" }, { status: 401 }) });
    await expect(get()).rejects.toMatchObject({ kind: "unknown" });
    expect(events.onClockSkew).toHaveBeenCalled();
    expect(events.onOver).not.toHaveBeenCalled();
  });

  it.each(["dpopNonce", "dpopInvalid"])("a server that keeps saying %s is not asked forever", async (code) => {
    const again = (): Response => Response.json({ code }, { status: 401 });
    for (let i = 0; i < 5; i += 1) muu.interrupt.push({ path: "/jmap/x", answer: again });
    await expect(get()).rejects.toMatchObject({ kind: "server-error" });
    expect(muu.log).toHaveLength(2);
  });
});
