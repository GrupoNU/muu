import { createServer, type IncomingMessage } from "node:http";

import type { JmapInvocation } from "@muu/core/api/jmap";
import { FakeMuu } from "@muu/core/testing/fakeMuu";

import { demoServers } from "../../src/demo/data";
import { DemoServer } from "../../src/demo/server";
import { SERVER } from "../../src/test/actingPhone";
import type { Message } from "../../src/test/mailServer";
import { fetchOf } from "../../src/test/muuFetch";
import { FakeRelay, PushDesk, PushServer, type Made } from "../../src/test/push";
import { seal } from "./seal";

/**
 * A Muu with invented mail that sends notices, and the relay that takes them, for the app on an
 * emulator (README.md, "Notifications"). Google is not here: what it would hand to the phone waits
 * in a queue, and run.mjs puts it in through the door of the build. Run it with that, not alone.
 *
 * ana@example.com is on a server that says exactly what changes, so its mail is kept on the
 * phone. demo@example.com is on one that sends mail, for the answers.
 *
 *   GET /check/queue      what waits to be handed to the phone, once
 *   GET /check/did        what was done at the server of ana
 *   GET /check/sent       what demo sent
 *   GET /check/sent-by-ana  what ana sent: three of her messages are for answering without a connection
 *   GET /check/told       the subscriptions, and what the relay knows
 *   GET /check/arrive?who&from&subject&thread&count
 *                         mail that arrives, and its notice. With who=demo&row=1, one that wants its
 *                         answers at another address than the one that wrote: a reply from the
 *                         notice is kept as a draft, and a notice says so
 *   GET /check/read?n     ana reads her n newest somewhere else: the picture of what is left
 *   GET /check/notice?who&kind
 *                         send.failed, device.added, session.revoked, or something nobody knows
 *   GET /check/again      the last one, as somebody who kept it would send it
 *   GET /check/stranger   something that no key of the phone opens
 *   GET /check/hidden     from now on it does not say from whom (MUU_PUSH_CONTENT=none); again, and it does
 *   GET /check/wipe?wipe  the sessions end, with an order to erase or without one
 *   GET /check/ahead?days its clock, so many days ahead, for a phone whose clock was put ahead too
 *                         (adb shell cmd alarm set-time): a subscription is made again from day 30 on
 *   GET /check/asked      how many requests there were about the mail of ana
 *   GET /check/end
 */
const { MUU_PUSH_LISTEN = "" } = process.env;

async function bodyOf(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

/** Mail that has no notices, with them. */
const withDesk = (resource: typeof fetch, desk: PushDesk): typeof fetch => async (input, init) => {
  const { pathname } = new URL(input as string);
  if (pathname === "/.well-known/jmap") {
    const session = (await (await resource(input, init)).json()) as { readonly capabilities: object };
    return new Response(JSON.stringify({ ...session, state: desk.state, capabilities: { ...session.capabilities, ...desk.capabilities } }), { headers: { "Content-Type": "application/json" } });
  }
  if (pathname === "/jmap/api") {
    const { methodCalls } = JSON.parse(init?.body as string) as { readonly methodCalls: readonly JmapInvocation[] };
    if (methodCalls.every(([name]) => name.startsWith("PushSubscription/"))) {
      return new Response(JSON.stringify({ sessionState: desk.state, methodResponses: methodCalls.map(([name, args, id]) => [...desk.answer(name, args), id]) }), { headers: { "Content-Type": "application/json" } });
    }
  }
  return resource(input, init);
};

(MUU_PUSH_LISTEN === "" ? it.skip : it)(
  "sends notices of invented mail until it is told to end",
  async () => {
    const queue: { readonly m: string; readonly silent: boolean }[] = [];
    const relay = new FakeRelay();
    const people = { ana: "ana@example.com", demo: "demo@example.com" } as const;
    const ana = new PushServer();
    const inbox = ana.folder("INBOX", "inbox");
    for (const [name, role] of [["Archive", "archive"], ["Trash", "trash"], ["Junk", "junk"], ["Drafts", "drafts"], ["Sent", "sent"], ["Obras", null]] as const) ana.folder(name, role);
    ana.identities = [{ id: "i1", name: "Ana", email: people.ana }, { id: "i2", name: "Ventas", email: "sales@example.com" }];
    const [data] = demoServers(Date.now(), 0);
    const [company] = data?.accounts ?? [];
    if (data === undefined || company === undefined) throw new Error("no company");
    const rows = company.emails.map((row, n) => (n === 1 ? { ...row, replyTo: [{ name: "Lista de la obra", email: "lista@obras.example.com" }] } : row));
    const demo = new DemoServer({ ...data, origin: SERVER, accounts: [{ ...company, emails: rows }, ...data.accounts.slice(1)] });
    const desks = { ana: ana.desk, demo: new PushDesk() };
    const resources = { ana: fetchOf(ana, people.ana), demo: withDesk(demo.fetch, desks.demo) };
    let count = 0;
    const add = (from: string, subject: string, thread?: string, ago = 0): Message => {
      const message = ana.add(inbox, Math.floor(Date.now() / 1000) - ago, thread === undefined ? {} : { thread });
      const words = `Hola Ana, ${subject.toLowerCase()}: esto es el texto y no tiene que verse en ningún aviso.`;
      const part = { partId: "1", blobId: null, size: words.length, name: null, type: "text/html", charset: "utf-8", disposition: null, cid: null, language: null, location: null };
      ana.texts.set(message.blob, { subject, preview: words, hasAttachment: false, size: 900, from: [{ name: from, email: "nobody.7731@example.org" }], htmlBody: [part], textBody: [part], bodyValues: { "1": { value: `<p>${words}</p>`, isEncodingProblem: false, isTruncated: false } }, attachments: [] });
      return message;
    };
    // For what is answered and passed on without a connection (L2-mobile-store.md §8.6).
    const file = { partId: "2", blobId: "plan-blob", size: 9, name: "plano.pdf", type: "application/pdf", charset: null, disposition: "attachment", cid: null, language: null, location: null };
    for (const [subject, change] of [
      ["Plano para Ventas", { to: [{ name: null, email: "sales@example.com" }], cc: [{ name: "Luis", email: "luis@example.org" }], hasAttachment: true, attachments: [file] }],
      ["Lista de la obra", { replyTo: [{ name: null, email: "lista@obras.example.com" }] }],
      ["Un texto muy largo", { bodyValues: { "1": { value: "<p>Empieza, y el servidor lo corta", isEncodingProblem: false, isTruncated: true } } }],
    ] as const) {
      const { blob } = add("Bea Duarte", subject, undefined, 60);
      ana.texts.set(blob, { ...ana.texts.get(blob), ...change });
    }
    for (let n = 0; n < 12; n += 1) add(["Bea Duarte", "Luis Prado"][n % 2] ?? "", `Presupuesto ${n}`, undefined, 3600 * (n + 1));

    let address: string = people.ana;
    const muu: FakeMuu = new FakeMuu({
      host: new URL(SERVER).host,
      domains: ["example.com"],
      resource: (input, init) => {
        const token = /^DPoP (.+)$/.exec((init?.headers as Record<string, string> | undefined)?.Authorization ?? "")?.[1] ?? "";
        const { login = address } = muu.sessions.get(token) ?? {};
        return resources[login === people.demo ? "demo" : "ana"](input, init);
      },
    });

    const seqs = new Map<string, number>();
    let last: { readonly m: string; readonly silent: boolean } | undefined;
    const send = (one: Made, notice: object, silent = false): void => {
      if (!relay.registered.has(one.url)) return;
      const seq = (seqs.get(one.id) ?? 0) + 1;
      if (!silent) seqs.set(one.id, seq);
      last = { m: seal(JSON.stringify(silent ? notice : { ...notice, "muu:seq": seq }), one.keys), silent };
      queue.push(last);
    };
    for (const desk of Object.values(desks)) desk.prove = (one) => { queue.push({ m: seal(JSON.stringify({ "@type": "PushVerification", pushSubscriptionId: one.id, verificationCode: one.code }), one.keys), silent: false }); };
    const all = (who: "ana" | "demo", notice: object, silent = false): number => {
      const active = [...desks[who].made.values()].filter(({ state }) => state === "active");
      for (const one of active) send(one, notice, silent);
      return active.length;
    };
    const told: Message[] = [];
    let isHidden = false;
    let days = 0;
    const date = (second: number): string => new Date(second * 1000).toISOString().replace(".000", "");

    const check = (url: string): unknown => {
      const { pathname, searchParams } = new URL(`http://x${url}`);
      const said = (name: string, other: string): string => searchParams.get(name) ?? other;
      const who = said("who", "ana") === "demo" ? "demo" : "ana";
      switch (pathname) {
        case "/check/queue":
          return queue.splice(0);
        case "/check/did":
          return ana.did.map(({ blob, what }) => ({ subject: ana.texts.get(blob)?.subject, what }));
        case "/check/told":
          return { desks: Object.fromEntries(Object.entries(desks).map(([name, desk]) => [name, [...desk.made.values()].map(({ id, state, maps }) => ({ id, state, maps }))])), relay: [...relay.registered.values()], revoked: relay.revoked.length };
        case "/check/arrive": {
          const from = said("from", "Bea Duarte");
          const many = Number(said("count", "1"));
          const emails = Array.from({ length: Math.min(many, 5) }, (_, n) => {
            count += 1;
            const subject = many > 1 ? `${said("subject", "Plano corregido")} ${n + 1}` : said("subject", "Plano corregido");
            if (who === "demo") {
              const row = rows[n + Number(said("row", "0"))];
              return { id: row?.id, threadId: row?.threadId, mailboxIds: row?.mailboxIds, receivedAt: row?.receivedAt, from: row?.from, subject: row?.subject };
            }
            const message = add(from, subject, searchParams.get("thread") ?? undefined);
            told.push(message);
            return { id: message.id, threadId: message.thread, mailboxIds: { [message.folder]: true }, receivedAt: date(message.second), ...(isHidden ? { "muu:redacted": true } : { from: [{ name: from, email: "nobody.7731@example.org" }], subject }) };
          });
          return all(who, { "@type": "EmailPush", accountId: who === "ana" ? "a1" : company.id, state: "e:1", emailCount: null, emails, "muu:omitted": many - emails.length });
        }
        case "/check/read": {
          for (const message of told.splice(-Number(said("n", "1")))) ana.change((touch) => { message.keywords = { $seen: true }; touch(message); });
          return all("ana", { "@type": "EmailCount", accountId: "a1", count: told.length, updated: new Date().toISOString(), "muu:live": told.map(({ id }) => id), "muu:liveTruncated": false }, true);
        }
        case "/check/notice": {
          const kind = said("kind", "send.failed");
          return all(who, { "@type": "MuuNotice", ...(kind === "session.revoked" ? {} : { accountId: who === "ana" ? "a1" : company.id }), kind, ...(kind === "device.added" ? { deviceId: "dv_x" } : {}) });
        }
        case "/check/again":
          if (last !== undefined) queue.push(last);
          return last !== undefined;
        case "/check/stranger":
          queue.push({ m: Buffer.alloc(2048, 7).toString("base64url"), silent: searchParams.has("silent") });
          return true;
        case "/check/hidden":
          isHidden = !isHidden;
          return isHidden;
        case "/check/ahead":
          days = Number(said("days", "0"));
          return days;
        case "/check/asked":
          return ana.requests.length;
        case "/check/wipe":
          muu.endSessions("user_revoked", said("wipe", "1") === "1");
          return true;
        case "/check/count":
          return count;
        default:
          return undefined;
      }
    };
    let over: () => void = () => undefined;
    const end = new Promise<void>((resolve) => {
      over = resolve;
    });
    const server = createServer((request, response) => {
      const answer = async (): Promise<void> => {
        const path = request.url ?? "";
        muu.now = Date.now() + days * 86_400_000;
        relay.now = muu.now;
        if (path === "/check/end") over();
        if (path === "/check/sent-by-ana") {
          response.end(`${JSON.stringify(ana.sent, null, 1)}\n`);
          return;
        }
        if (path === "/check/sent") {
          const asked = await demo.fetch(`${SERVER}/jmap/api`, { method: "POST", body: JSON.stringify({ using: [], methodCalls: [["EmailSubmission/get", { accountId: company.id, ids: null }, "s"]] }), headers: { "Content-Type": "application/json" } });
          response.end(await asked.text());
          return;
        }
        const said = check(path);
        if (said !== undefined || path === "/check/end") {
          response.setHeader("Content-Type", "application/json");
          response.end(`${JSON.stringify(said ?? true, null, 1)}\n`);
          return;
        }
        const { authorization, dpop, "content-type": type } = request.headers;
        const headers = { ...(authorization === undefined ? {} : { Authorization: authorization }), ...(typeof dpop === "string" ? { DPoP: dpop } : {}), ...(type === undefined ? {} : { "Content-Type": type }) };
        if (path.startsWith("/oauth/authorize")) {
          address = decodeURIComponent(/[?&]login_hint=([^&]+)/.exec(path)?.[1] ?? "") || address;
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(`<meta name="viewport" content="width=device-width"><h1>${address}</h1><a href="${muu.signInAt(SERVER + path, address)}" style="display:block;padding:60px;font-size:40px;background:#ddd">Entrar</a>`);
          return;
        }
        const body = await bodyOf(request);
        const init = { method: request.method ?? "GET", headers, ...(body === "" ? {} : { body }) };
        const from = await (path === "/v1/registrations" ? relay.fetch(path, init) : muu.fetch(SERVER + path, init));
        response.statusCode = from.status;
        from.headers.forEach((value, name) => response.setHeader(name, value));
        const bytes = Buffer.from(await from.arrayBuffer());
        response.setHeader("Content-Length", bytes.length);
        response.end(bytes);
      };
      answer().catch((error: unknown) => {
        response.statusCode = 500;
        response.end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(Number(MUU_PUSH_LISTEN), "127.0.0.1", resolve));
    process.stdout.write(`listening on ${MUU_PUSH_LISTEN}\n`);
    await end;
    server.close();
  },
  24 * 60 * 60_000,
);
