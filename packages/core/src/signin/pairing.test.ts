import { describe, expect, it } from "vitest";

import { PairingClient, PairingError } from "./pairing";

function answering(status: number, body: string): { client: PairingClient; asked: string[] } {
  const asked: string[] = [];
  const client = new PairingClient((method, path, sent) => {
    asked.push(`${method} ${path}${sent === undefined ? "" : ` ${sent}`}`);
    return Promise.resolve({ status, text: () => Promise.resolve(body) });
  });
  return { client, asked };
}

describe("adding a phone", () => {
  it("makes a code, or says why not", async () => {
    const good = answering(201, '{"id":"pr_a","qr":"https://mail.example.test/pair#v=1&c=x","expiresIn":120}');
    expect(await good.client.create()).toEqual({ id: "pr_a", qr: "https://mail.example.test/pair#v=1&c=x", expiresIn: 120 });
    expect(good.asked).toEqual(["POST /oauth/pairing {}"]);
    for (const [status, body, code] of [
      [403, '{"code":"recent_password"}', "recent_password"],
      [429, '{"code":"rateLimited"}', "rateLimited"],
      [500, "oops", "failed"],
      [201, "{}", "failed"],
    ] as const) {
      await expect(answering(status, body).client.create()).rejects.toEqual(new PairingError(code));
    }
  });

  it("follows it", async () => {
    const claimed = answering(200, '{"state":"claimed","expiresIn":97,"deviceName":"Pixel","clientName":"Muu"}');
    const want = { state: "claimed", expiresIn: 97, deviceName: "Pixel", clientName: "Muu", introducesItselfAsMuu: false, problem: undefined };
    expect(await claimed.client.get("pr_a/x")).toEqual(want);
    expect(await claimed.client.approve("pr_a", "47")).toEqual(want);
    await claimed.client.cancel("pr_a");
    expect(claimed.asked).toEqual([
      "GET /oauth/pairing/pr_a%2Fx",
      'POST /oauth/pairing/pr_a/approve {"matchCode":"47"}',
      'POST /oauth/pairing/pr_a/approve {"matchCode":""}',
    ]);
  });

  it("never takes what it does not know for a yes", async () => {
    for (const [status, body] of [[404, '{"state":"approved"}'], [200, '{"state":"splendid"}'], [200, ""]] as const) {
      expect((await answering(status, body).client.get("pr_a")).state).toBe("expired");
    }
    await expect(answering(503, "").client.get("pr_a")).rejects.toThrow(PairingError);
  });
});
