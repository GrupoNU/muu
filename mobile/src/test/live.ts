import { readFileSync } from "node:fs";
import { request } from "node:https";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { connect as secureConnect } from "node:tls";

import { sendingFiles } from "../compose/fileBody";
import { TestPhone } from "./phone";

/**
 * A real Muu, for the tests that ask one (accounts/live.test.ts,
 * compose/live.test.ts). They are skipped unless told where it is:
 *
 *   MUU_LIVE_USERS   a file with `address:password` lines, two of them, of
 *                    mailboxes made for this. Never a person's.
 *   MUU_LIVE_CA      the certificate authority of that server, if private
 *   MUU_LIVE_TUNNEL  host:port every connection goes to, whatever its name
 */
const { MUU_LIVE_USERS, MUU_LIVE_CA, MUU_LIVE_TUNNEL } = process.env as Readonly<Record<string, string | undefined>>;
export const users = MUU_LIVE_USERS === undefined ? [] : readUsers(MUU_LIVE_USERS);

function readUsers(file: string): { address: string; password: string }[] {
  return readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [address = "", password = ""] = line.replace("{PLAIN}", "").split(":");
      return { address, password };
    });
}

/** Node's own HTTPS, sent through the tunnel, behaving like the phone's fetch. */
export const wire: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const url = new URL(input as string);
    const [host = "", port = "443"] = (MUU_LIVE_TUNNEL ?? `${url.hostname}:443`).split(":");
    const outgoing = request(
      url,
      {
        method: init?.method ?? "GET",
        // Without the port, as browsers and phones send it.
        headers: { ...(init?.headers as Record<string, string>), Host: url.hostname },
        ...(MUU_LIVE_CA === undefined ? {} : { ca: readFileSync(MUU_LIVE_CA) }),
        createConnection: () =>
          secureConnect({
            socket: connect(Number(port), host),
            servername: url.hostname,
            ...(MUU_LIVE_CA === undefined ? {} : { ca: readFileSync(MUU_LIVE_CA) }),
          }),
      },
      (incoming) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const one of [value].flat()) if (one !== undefined) headers.append(name, one);
        }
        const status = incoming.statusCode ?? 0;
        const empty = status === 204 || status === 304;
        const body = empty ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>);
        incoming.on("error", () => undefined);
        resolve(new Response(body, { status, headers }));
      },
    );
    outgoing.on("error", (error) => {
      reject(new TypeError("The server could not be reached.", { cause: error }));
    });
    init?.signal?.addEventListener("abort", () => {
      outgoing.destroy();
    });
    outgoing.end(init?.body as string | Uint8Array | undefined);
  });

/** The person: opens the page, types and sends it. This is the browser, not the app. */
export async function person(url: string, address: string, password: string): Promise<string> {
  const page = await wire(url);
  const txn = /name="txn" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const cookies = page.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
  const { origin } = new URL(url);
  const sent = await wire(`${origin}/oauth/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: origin,
      Cookie: cookies.join("; "),
    },
    body: new URLSearchParams({ txn, username: address, password }).toString(),
  });
  if (sent.status !== 303) throw new Error(`the page said ${sent.status}: ${(await sent.text()).slice(0, 2000)}`);
  return sent.headers.get("Location") ?? "";
}

export class LivePhone extends TestPhone {
  /** What there is to upload, whichever folder it is in. */
  readonly uploads = new Map<string, string>();
  /** Under whatever signs the requests, as in the app (accounts/phone.ts). */
  override readonly fetchImpl: typeof fetch = sendingFiles(
    (input, init) => (this.online ? wire(input, init) : Promise.reject(new TypeError("offline"))),
    {
      upload: async (_id, path, url, headers, onProgress) => {
        const body = Buffer.from(this.uploads.get(path) ?? "", "latin1");
        const response = await wire(url, { method: "POST", headers, body });
        onProgress(body.length);
        return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
      },
      cancelUpload: () => undefined,
    },
  );
}

export const until = async (what: string, check: () => boolean, ms = 20_000): Promise<number> => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`waited in vain: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return Date.now() - start;
};
