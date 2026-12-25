import { describe, expect, it } from "vitest";

import { JmapClient } from "./jmap";

const asked: { method: string | undefined; body: unknown }[] = [];
const clientOf = (headers: Record<string, string>): JmapClient =>
  new JmapClient(undefined, {
    baseUrl: "https://mail.example.com",
    fetchImpl: (_input, init) => {
      asked.push({ method: init?.method, body: init?.body });
      return Promise.resolve(new Response(JSON.stringify({ methodResponses: [["Core/echo", {}, "t"]] }), { headers }));
    },
  });

describe("the time of the server", () => {
  it("is what its answer is dated, to a question no cache can answer", async () => {
    expect(await clientOf({ Date: "Thu, 24 Dec 2026 12:00:05 GMT" }).serverTime()).toBe(Date.UTC(2026, 11, 24, 12, 0, 5));
    expect(asked.at(-1)?.method).toBe("POST");
  });

  it("is not known when the answer has no date", async () => {
    expect(await clientOf({}).serverTime()).toBeUndefined();
    expect(await clientOf({ Date: "today" }).serverTime()).toBeUndefined();
  });
});
