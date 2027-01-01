import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import { FakeMuu } from "@muu/core/testing/fakeMuu";

import { SERVER } from "../../src/test/actingPhone";
import { ActingServer } from "../../src/test/actingServer";
import { fetchOf } from "../../src/test/muuFetch";

/**
 * A Muu with invented mail, in memory and without passwords, for the app on an emulator: what is
 * done there without a connection is seen from here. It runs only when it is told where to
 * listen, until somebody says that it is over:
 *
 *   MUU_KEPT_LISTEN=8099 npx jest tools/kept-check
 *
 * The app is built with EXPO_PUBLIC_MUU_TEST_TUNNEL="mail.example.com=8099" (tools/test-tunnel),
 * and `adb reverse tcp:8099 tcp:8099` brings it here. The address to sign in with is
 * ana@example.com, or eva@example.com for another account. README.md says what is looked at.
 *
 *   GET  /check/did      what the app asked to be done, in order
 *   GET  /check/asked    how many requests there were, and how many were for the text of messages
 *   GET  /check/pace     how the first download goes: how many headers and texts it gave, and when, in seconds
 *   POST /check/arrive   new mail; with ?500, so many
 *   POST /check/refuse   from now on it says no to every change; again, and it does not
 *   POST /check/wipe     orders to erase
 *   POST /check/end      it is over
 *
 * MUU_KEPT_COUNT is how many messages ana has: 300, or up to 100000 to measure. With
 * MUU_KEPT_LARGE=100 the newest one brings a file of 100 MB.
 */
const { MUU_KEPT_LISTEN = "", MUU_KEPT_COUNT = "300", MUU_KEPT_LARGE = "" } = process.env;
const DAY = 86_400;
const SUBJECTS = ["Presupuesto de la obra", "Reunión del jueves", "Factura de octubre", "Fotos del viaje", "Turno con el médico", "Cambio de horario", "Las zanahorias del domingo", "Plano corregido"];
const PEOPLE = ["Bea Duarte", "Luis Prado", "Estudio Aurora", "Marta Gil", "Nora Ibáñez"];

const LARGE = "large";
const largeSize = Number(MUU_KEPT_LARGE) * 1024 * 1024;
const fileOf = (blob: string): string | Uint8Array<ArrayBuffer> => (blob === `${LARGE}-2` ? new Uint8Array(largeSize).fill(37) : `Plano de la casa, hoja ${blob}. nobody.7731 `.repeat(4000));
/** Of {@link fileOf}, without making it for each message. */
const SHEET = fileOf("-2").length;

function serverWith(count: number): ActingServer {
  const server = new ActingServer();
  const now = Math.floor(Date.now() / 1000);
  const inbox = server.folder("INBOX", "inbox");
  for (const [name, role] of [["Archive", "archive"], ["Trash", "trash"], ["Junk", "junk"], ["Sent", "sent"], ["Drafts", "drafts"], ["Obras", null]] as const) server.folder(name, role);
  for (let n = 0; n < count; n += 1) add(server, inbox, now - 60 - Math.floor((n * n * 40 * DAY) / (count * count)), n);
  if (MUU_KEPT_LARGE !== "") addLarge(server, inbox, now);
  return server;
}

function addLarge(server: ActingServer, folder: string, second: number): void {
  const { blob } = server.add(folder, second, { blob: LARGE });
  const part = { partId: "1", blobId: null, size: 20, name: null, type: "text/html", charset: "utf-8", disposition: null, cid: null, language: null, location: null };
  server.texts.set(blob, {
    subject: "Planos completos", preview: "Van todos juntos.", hasAttachment: true, size: largeSize, from: [{ name: "Estudio Aurora", email: "nobody.7731@example.org" }],
    htmlBody: [part], textBody: [part], bodyValues: { "1": { value: "<p>Van todos juntos.</p>", isEncodingProblem: false, isTruncated: false } },
    attachments: [{ ...part, partId: "2", blobId: `${LARGE}-2`, name: "planos.pdf", type: "application/pdf", size: largeSize, disposition: "attachment" }],
  });
}

function add(server: ActingServer, folder: string, second: number, n: number): void {
  const { blob } = server.add(folder, second);
  const subject = `${SUBJECTS[n % SUBJECTS.length] ?? ""} ${n}`;
  const words = `Hola Ana, te escribo por ${subject.toLowerCase()}. Zanahorias, tomates y un sobre número ${n}.`;
  const part = { partId: "1", blobId: null, size: words.length, name: null, type: "text/html", charset: "utf-8", disposition: null, cid: null, language: null, location: null };
  const isFile = n % 3 === 0;
  server.texts.set(blob, {
    subject, preview: words, hasAttachment: isFile, size: 4000,
    from: [{ name: PEOPLE[n % PEOPLE.length] ?? "", email: `nobody.7731.${n % PEOPLE.length}@example.org` }],
    htmlBody: [part], textBody: [part],
    bodyValues: { "1": { value: `<p>${words}</p><p>Un saludo.</p>`, isEncodingProblem: false, isTruncated: false } },
    attachments: isFile ? [{ ...part, partId: "2", blobId: `${blob}-2`, name: `plano-${n}.txt`, type: "text/plain", size: SHEET + blob.length * 4000, disposition: "attachment" }] : [],
  });
}

/** What one request asked for, by what the server answered: headers of a list, and texts. */
class Pace {
  private began = 0;
  private headers = 0;
  private texts = 0;
  private firstText: number | undefined;
  private lastHeader = 0;
  private lastText = 0;

  heard(body: string, answer: string): void {
    const now = Date.now();
    if (this.began === 0) this.began = now;
    const { methodResponses = [] } = JSON.parse(answer) as { readonly methodResponses?: readonly (readonly [string, { readonly list?: readonly object[] }])[] };
    const [emails = 0] = methodResponses.flatMap(([name, { list = [] }]) => (name === "Email/get" ? [list.length] : []));
    if (emails === 0) return;
    if (body.includes("fetchHTMLBodyValues")) {
      this.texts += emails;
      this.firstText ??= now;
      this.lastText = now;
    } else {
      this.headers += emails;
      this.lastHeader = now;
    }
  }

  get said(): object {
    const at = (when: number | undefined): number | undefined => (when === undefined || when === 0 ? undefined : (when - this.began) / 1000);
    return { headers: this.headers, texts: this.texts, firstText: at(this.firstText), lastHeader: at(this.lastHeader), lastText: at(this.lastText), now: this.began === 0 ? undefined : at(Date.now()) };
  }
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

(MUU_KEPT_LISTEN === "" ? it.skip : it)(
  "serves invented mail until it is told to end",
  async () => {
    const mail = new Map(["ana", "eva"].map((name) => [`${name}@example.com`, serverWith(name === "ana" ? Number(MUU_KEPT_COUNT) : 40)]));
    let address = "ana@example.com";
    const muu: FakeMuu = new FakeMuu({
      host: new URL(SERVER).host,
      domains: ["example.com"],
      resource: async (input, init) => {
        const token = /^DPoP (.+)$/.exec((init?.headers as Record<string, string> | undefined)?.Authorization ?? "")?.[1] ?? "";
        const { login = address } = muu.sessions.get(token) ?? {};
        return fetchOf(mail.get(login) ?? new ActingServer(), login, fileOf)(input, init);
      },
    });
    const did = (): readonly unknown[] => [...mail].flatMap(([who, server]) => server.did.map(({ blob, what }) => ({ who, subject: server.texts.get(blob)?.subject, what })));
    let over: () => void = () => undefined;
    const end = new Promise<void>((resolve) => {
      over = resolve;
    });
    let count = 10_000;
    let isRefusing = false;
    const pace = new Pace();
    const check = (url: string): unknown => {
      const [path = "", most] = url.split("?");
      const many = Number(most ?? 1) || 1;
      const ana = mail.get("ana@example.com");
      if (ana === undefined) return undefined;
      switch (path) {
        case "/check/did":
          return did();
        case "/check/asked":
          return [...mail].map(([who, { requests, reads, sessions }]) => ({ who, requests: requests.length, reads, sessions, last: requests.slice(-3) }));
        case "/check/pace":
          return pace.said;
        case "/check/arrive":
          ana.change(() => {
            for (let n = 0; n < many; n += 1) add(ana, ana.data.folders[0]?.id ?? "", Math.floor(Date.now() / 1000), (count += 1));
          });
          return count;
        case "/check/refuse":
          isRefusing = !isRefusing;
          for (const server of mail.values()) server.refuses = () => (isRefusing ? { type: "forbidden" } : undefined);
          return isRefusing;
        case "/check/wipe":
          muu.endSessions("user_revoked", true);
          return true;
        case "/check/end":
          over();
          return true;
        default:
          return undefined;
      }
    };
    const server = createServer((request, response) => {
      const answer = async (): Promise<void> => {
        const path = request.url ?? "";
        muu.now = Date.now();
        const said = check(path);
        if (said !== undefined) {
          response.setHeader("Content-Type", "application/json");
          response.end(`${JSON.stringify(said, null, 1)}\n`);
          return;
        }
        if (path.startsWith("/oauth/authorize")) {
          address = decodeURIComponent(/[?&]login_hint=([^&]+)/.exec(path)?.[1] ?? "") || address;
          // A tap, because a browser does not follow one to an app by itself.
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(`<meta name="viewport" content="width=device-width"><h1>${address}</h1><a href="${muu.signInAt(SERVER + path, address)}" style="display:block;padding:60px;font-size:40px;background:#ddd">Entrar</a>`);
          return;
        }
        const { authorization, dpop, "content-type": type } = request.headers;
        const headers = { ...(authorization === undefined ? {} : { Authorization: authorization }), ...(typeof dpop === "string" ? { DPoP: dpop } : {}), ...(type === undefined ? {} : { "Content-Type": type }) };
        const body = await bodyOf(request);
        const from = await muu.fetch(SERVER + path, { method: request.method ?? "GET", headers, ...(body === "" ? {} : { body }) });
        response.statusCode = from.status;
        from.headers.forEach((value, name) => response.setHeader(name, value));
        // As a careless machine in front of a server would: neither of them may end on the disk (tools/clearOnDisk.js).
        response.setHeader("Cache-Control", "public, max-age=86400");
        response.setHeader("Set-Cookie", "seen=cookie-7731; Max-Age=86400; Path=/");
        const bytes = Buffer.from(await from.arrayBuffer());
        response.setHeader("Content-Length", bytes.length);
        response.end(bytes);
        if (path === "/jmap/api" && from.status === 200) pace.heard(body, bytes.toString("utf8"));
      };
      answer().catch((error: unknown) => {
        response.statusCode = 500;
        response.end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(Number(MUU_KEPT_LISTEN), "127.0.0.1", resolve));
    process.stdout.write(`listening on ${(server.address() as AddressInfo).port}\n`);
    await end;
    server.close();
  },
  24 * 60 * 60_000,
);
