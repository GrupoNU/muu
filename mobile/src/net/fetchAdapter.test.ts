import { apiErrorFromThrown } from "@muu/core/api/errors";

import { standardErrors } from "./fetchAdapter";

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
