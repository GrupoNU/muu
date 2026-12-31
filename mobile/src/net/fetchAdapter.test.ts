import { apiErrorFromThrown } from "@muu/core/api/errors";

import { impatient, standardErrors, unstored } from "./fetchAdapter";

class FetchError extends Error {}
const failing = standardErrors(() => Promise.reject(new FetchError("native failure")));

const kindOf = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "no error",
    (error: unknown) => apiErrorFromThrown(error).kind,
  );

describe("the platform's fetch, as the core expects it", () => {
  it("reads as offline when the server cannot be reached", async () => {
    expect(await kindOf(failing("https://mail.example.com"))).toBe("network");
  });

  it("reads as cancelled when the caller cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await kindOf(failing("https://mail.example.com", { signal: controller.signal }))).toBe(
      "aborted",
    );
  });

  it("passes an answer through", async () => {
    const answer = new Response("{}");
    expect(await standardErrors(() => Promise.resolve(answer))("https://mail.example.com")).toBe(answer);
  });
});

describe("a question nobody answers", () => {
  /** Like a connection that died: it only ends when it is told to. */
  const dead = standardErrors(
    (_input, init) =>
      new Promise((_resolve, reject) => {
        const stop = (): void => {
          reject(new FetchError("stopped"));
        };
        if (init?.signal?.aborted === true) stop();
        init?.signal?.addEventListener("abort", stop);
      }),
  );

  it("counts as no connection after a while", async () => {
    expect(await kindOf(impatient(dead, 20)("https://mail.example.com", { method: "POST" }))).toBe("network");
  });

  it("is still cancelled by whoever asked it", async () => {
    const controller = new AbortController();
    const asked = kindOf(impatient(dead, 5000)("https://mail.example.com", { method: "POST", signal: controller.signal }));
    controller.abort();
    expect(await asked).toBe("aborted");
  });

  it("is let alone when it is a file or a stream", async () => {
    const seen = jest.fn(() => Promise.resolve(new Response("x")));
    await impatient(seen, 1)("https://mail.example.com/file");
    expect(seen).toHaveBeenCalledWith("https://mail.example.com/file", undefined);
  });
});

it("asks for everything to stay out of the cache of the phone, that is in clear, and changes nothing else", async () => {
  const asked: RequestInit[] = [];
  const ask = unstored((_input, init) => {
    asked.push(init ?? {});
    return Promise.resolve(new Response("{}"));
  });
  await ask("https://mail.example.com/.well-known/jmap");
  await ask("https://mail.example.com/jmap/api", { method: "POST", body: "{}", headers: { Authorization: "DPoP x", DPoP: "y", "cache-control": "max-age=60" } });
  const headers = asked.map((init) => new Headers(init.headers));
  expect(headers.map((one) => one.get("Cache-Control"))).toEqual(["no-store", "no-store"]);
  expect([headers[1]?.get("Authorization"), headers[1]?.get("DPoP"), asked[1]?.method, asked[1]?.body]).toEqual(["DPoP x", "y", "POST", "{}"]);
});
