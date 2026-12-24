import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "./errors";
import { JmapClient } from "./jmap";
import { isTemporary, pause, pauseBeforeReopening } from "./patience";

const credential = { username: "ana@example.test", password: "x" };

/** Answers with each response in turn, the last one for ever. */
function answering(...responses: readonly (() => Response)[]): {
  fetchImpl: typeof fetch;
  bodies: unknown[];
} {
  const bodies: unknown[] = [];
  const fetchImpl = ((_url: string, init: RequestInit) => {
    const answer = responses[Math.min(bodies.length, responses.length - 1)];
    bodies.push(init.body);
    if (answer === undefined) throw new Error("no answer");
    return Promise.resolve(answer());
  }) as unknown as typeof fetch;
  return { fetchImpl, bodies };
}

const busy = (seconds: string) => () =>
  new Response(JSON.stringify({ detail: "too many sign-ins at once; retry later" }), {
    status: 429,
    headers: { "Content-Type": "application/problem+json", "Retry-After": seconds },
  });
const ok = (): Response => new Response(JSON.stringify({ methodResponses: [], sessionState: "s" }));

describe("a request to a busy server", () => {
  it("waits as long as it is told and is sent again, the same", async () => {
    const waits: number[] = [];
    const unauthorized = vi.fn();
    const { fetchImpl, bodies } = answering(busy("5"), busy("5"), ok);
    const client = new JmapClient(credential, {
      fetchImpl,
      onUnauthorized: unauthorized,
      pauseImpl: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    await client.call([["Core/echo", { hello: 1 }, "c"]]);
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
    expect(unauthorized).not.toHaveBeenCalled();
    for (const wait of waits) {
      expect(wait).toBeGreaterThanOrEqual(5_000);
      expect(wait).toBeLessThanOrEqual(7_500);
    }
  });

  it("gives up after a few times, with the error a screen can explain", async () => {
    const { fetchImpl, bodies } = answering(busy("5"));
    const client = new JmapClient(credential, { fetchImpl, pauseImpl: () => Promise.resolve() });
    await expect(client.fetchSession()).rejects.toMatchObject({
      kind: "rate-limited",
      retryAfterSeconds: 5,
    });
    expect(bodies).toHaveLength(4);
  });

  it.each([
    ["a wait nobody should sit through", busy("30")],
    ["no wait named", () => new Response("", { status: 429 })],
    ["another failure", () => new Response("", { status: 503, headers: { "Retry-After": "5" } })],
  ])("does not wait for %s", async (_, answer) => {
    const { fetchImpl, bodies } = answering(answer);
    const client = new JmapClient(credential, { fetchImpl, pauseImpl: () => Promise.resolve() });
    await expect(client.fetchSession()).rejects.toBeInstanceOf(ApiError);
    expect(bodies).toHaveLength(1);
  });
});

describe("pause", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lasts what it is asked, and ends at once when cut short", async () => {
    vi.useFakeTimers();
    let done = 0;
    const count = (): void => {
      done += 1;
    };
    const controller = new AbortController();
    void pause(1_000).then(count);
    void pause(60_000, controller.signal).then(count);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(2);
    await pause(60_000, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("opening a session again", () => {
  it("waits longer each time, up to a minute, and never less than it is told", () => {
    const down = new ApiError("server-error", "");
    const at = (attempts: number, error = down): number => pauseBeforeReopening(error, attempts) / 1000;
    expect(at(0)).toBeGreaterThanOrEqual(2);
    expect(at(0)).toBeLessThanOrEqual(3);
    expect(at(3)).toBeGreaterThanOrEqual(16);
    expect(at(500)).toBeGreaterThanOrEqual(60);
    expect(at(500)).toBeLessThanOrEqual(90);
    const told = new ApiError("rate-limited", "", { retryAfterSeconds: 30 });
    expect(at(0, told)).toBeGreaterThanOrEqual(30);
  });

  it("only gives up over what the server said of the credential", () => {
    const kinds = ["rate-limited", "server-error", "network"] as const;
    for (const kind of kinds) expect(isTemporary(new ApiError(kind, ""))).toBe(true);
    for (const kind of ["invalid-credentials", "not-provisioned", "wrong-host", "app-password-scope", "aborted"] as const) {
      expect(isTemporary(new ApiError(kind, ""))).toBe(false);
    }
  });
});
