import { describe, expect, it } from "vitest";

import { Relay, RelayError } from "./relay";

const ORIGIN = "https://relay.example.com";
const GOOD = { endpoint: `${ORIGIN}/p/v1/k1.abc`, expiresAt: "2027-03-23T00:00:00Z", revokeToken: "r" };
const WHO = { platform: "fcm", app: "com.example.muu", token: "t", vapidKey: "k", slot: 2 } as const;

function relay(status: number, body?: unknown) {
  const asked: { url: string; method: string | undefined; body: unknown }[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    asked.push({ url, method: init?.method, body: JSON.parse(init?.body as string) });
    return Promise.resolve(new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { relay: new Relay(ORIGIN, fetchImpl), asked };
}

describe("the relay", () => {
  it("is told the phone, the app, the key of the server and a slot, and nothing of the person", async () => {
    const { relay: one, asked } = relay(200, GOOD);
    expect(await one.register(WHO)).toEqual({ ...GOOD, expiresAt: Date.parse(GOOD.expiresAt) });
    expect(asked).toEqual([{ url: `${ORIGIN}/v1/registrations`, method: "POST", body: WHO }]);
    expect(one.host).toBe("relay.example.com");
  });

  it("does not send the notices of this phone somewhere else", async () => {
    for (const bad of [{ ...GOOD, endpoint: "https://elsewhere.example.net/p/v1/x" }, { ...GOOD, endpoint: `${ORIGIN}.example.net/p` }, { ...GOOD, expiresAt: "soon" }, {}, "<html>"]) {
      await expect(relay(200, bad).relay.register(WHO)).rejects.toEqual(new RelayError(200, "relay.unreadable"));
    }
  });

  it("says why not", async () => {
    await expect(relay(429, { code: "relay.rate_limited" }).relay.register(WHO)).rejects.toMatchObject({ status: 429, code: "relay.rate_limited" });
    await expect(relay(502, "bad gateway").relay.register(WHO)).rejects.toMatchObject({ code: "relay.unreadable" });
  });

  it("ends what it knows, and what it does not know is ended", async () => {
    const { relay: one, asked } = relay(204);
    expect(await one.revoke({ endpoint: GOOD.endpoint, revokeToken: "r" })).toBe(true);
    expect(asked[0]).toMatchObject({ method: "DELETE", body: { endpoint: GOOD.endpoint, revokeToken: "r" } });
    expect(await relay(404).relay.revoke(GOOD)).toBe(true);
    expect(await relay(503).relay.revoke(GOOD)).toBe(false);
  });
});
