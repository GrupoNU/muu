import { request as httpRequest } from "node:http";

/** What Jest leaves out of `fetch`, for a server of the tests that speaks plain HTTP. */
export const plainHttp: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const request = httpRequest(input as string, { method: init?.method ?? "GET", headers: init?.headers as Record<string, string> }, (response) => {
      const parts: Buffer[] = [];
      response.on("data", (part: Buffer) => parts.push(part));
      response.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        resolve({ ok: response.statusCode === 200, status: response.statusCode, headers: new Headers(), json: () => Promise.resolve(JSON.parse(text)), text: () => Promise.resolve(text) } as unknown as Response);
      });
    });
    request.on("error", reject);
    request.end(init?.body as string | undefined);
  });
