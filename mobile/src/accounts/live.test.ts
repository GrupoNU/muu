/**
 * @jest-environment node
 *
 * The app's sign-in and mail against a real Muu, over real TLS and a real mail
 * server. Skipped unless it is told where one is:
 *
 *   MUU_LIVE_USERS   a file with `address:password` lines, two of them, of
 *                    mailboxes made for this. Never a person's.
 *   MUU_LIVE_CA      the certificate authority of that server, if private
 *   MUU_LIVE_TUNNEL  host:port every connection goes to, whatever its name
 */
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { connect as secureConnect } from "node:tls";

import { LiveMail } from "../live/liveMail";
import { MailStore } from "../state/mailStore";
import { TestPhone } from "../test/phone";
import { SignIns } from "./signIns";

const { MUU_LIVE_USERS, MUU_LIVE_CA, MUU_LIVE_TUNNEL } = process.env as Readonly<Record<string, string | undefined>>;
const users = MUU_LIVE_USERS === undefined ? [] : readUsers(MUU_LIVE_USERS);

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
const wire: typeof fetch = (input, init) =>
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
    outgoing.end(init?.body as string | undefined);
  });

/** The person: opens the page, types and sends it. This is the browser, not the app. */
async function person(url: string, address: string, password: string): Promise<string> {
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

class LivePhone extends TestPhone {
  override readonly fetchImpl: typeof fetch = (input, init) =>
    this.online ? wire(input, init) : Promise.reject(new TypeError("offline"));
}

const until = async (what: string, check: () => boolean, ms = 20_000): Promise<number> => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`waited in vain: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return Date.now() - start;
};

(users.length < 2 ? describe.skip : describe)("against a real server", () => {
  jest.setTimeout(180_000);
  let clock = 0;
  const phone = new LivePhone();
  Object.assign(phone, { now: () => Date.now() + clock });
  const signIns = new SignIns(phone);
  const store = new MailStore();
  const quiet = { blocked: jest.fn(), clock: jest.fn() };

  const show = (): Promise<void> =>
    store.start(signIns.getState().signIns.map((item) => signIns.connection(item, quiet)));
  const said: string[] = [];
  const note = (line: string): void => void said.push(line);

  afterAll(() => {
    store.close();
    process.stdout.write(`${said.join("\n")}\n`);
  });

  it("finds the server, signs in and shows the inbox", async () => {
    await signIns.load();
    for (const { address, password } of users) {
      const found = await signIns.discover(address, new AbortController().signal);
      expect(found).toMatchObject({ status: "found", server: { host: `correo.${address.split("@")[1] ?? ""}` } });
      if (found.status !== "found") return;
      phone.person = (url) => person(url, address, password);
      const start = Date.now();
      expect(await signIns.signIn(found.server, address)).toMatchObject({ kind: "done" });
      note(`${address}: signed in, ${Date.now() - start} ms with the page`);
    }
    const start = Date.now();
    await show();
    const state = store.getState();
    note(`both accounts open: ${Date.now() - start} ms, ${state.list.rows.length} rows`);
    expect(state.trouble).toEqual({});
    expect(state.accounts.map(({ name, address }) => [name, address])).toEqual([
      ["Aurora Arquitectura", users[0]?.address],
      ["Cooperativa Litoral", users[1]?.address],
    ]);
    expect(state.accounts[0]?.brand.picture).toMatch(/^https:/);
    const picture = await wire(state.accounts[0]?.brand.picture ?? "");
    expect(picture.headers.get("Content-Type")).toBe("image/png");
    // Not the first row: the server may have put its notice of a new device there.
    expect(state.list.rows.slice(0, 4).some((row) => row.messages.length === 2)).toBe(true);
  });

  it("pages, archives with undo, stars and deletes, and the server agrees", async () => {
    await store.loadMore();
    expect(store.getState().list.rows.length).toBeGreaterThan(60);
    const rows = (): readonly { key: string }[] => store.getState().list.rows;
    const [, second] = store.getState().list.rows;
    await store.act("archive", [second!]);
    await store.refresh();
    expect(rows().some(({ key }) => key === second!.key)).toBe(false);
    await store.show({ kind: "mailbox", mailboxId: store.mailboxes(second!.account).find((m) => m.role === "archive")?.id ?? "" });
    expect(store.getState().list.rows.map((row) => row.latest.subject)).toEqual([second!.latest.subject]);
    const [archived] = store.getState().list.rows;
    await store.act("delete", [archived!]);
    await store.undo();
    await store.refresh();
    expect(store.getState().list.rows).toHaveLength(1);
    await store.show({ kind: "inbox" });
    const [first] = store.getState().list.rows;
    await store.act("star", [first!]);
    await store.act("markRead", [first!]);
    await store.refresh();
    expect(store.getState().list.rows[0]?.latest.keywords).toMatchObject({ $seen: true, $flagged: true });
    expect(store.getState().failedAction).toBe(0);
  });

  it("puts every inbox together", async () => {
    await store.show({ kind: "allInboxes" });
    expect(new Set(store.getState().list.rows.map((row) => row.account)).size).toBe(2);
    await store.show({ kind: "inbox" });
  });

  it("hears of a change made somewhere else", async () => {
    const live = new LiveMail(store);
    live.setFront(true);
    // Let the first state go by.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    // Another device of the same person.
    const other = new SignIns(new LivePhone());
    await other.load();
    const [first] = signIns.getState().signIns;
    const { address, password } = users[0]!;
    const there = new LivePhone();
    there.person = (url) => person(url, address, password);
    const elsewhere = new SignIns(there);
    await elsewhere.load();
    await elsewhere.signIn(first!.server, address);
    const theirs = new MailStore();
    await theirs.start([elsewhere.connection(elsewhere.getState().signIns[0]!, quiet)]);
    const target = theirs.getState().list.rows[3]!;
    const subject = target.latest.subject;
    expect(store.getState().list.rows.some((row) => row.latest.subject === subject)).toBe(true);
    const started = Date.now();
    await theirs.act("archive", [target]);
    await until("the change", () => !store.getState().list.rows.some((row) => row.latest.subject === subject));
    note(`a change made on another device was on screen ${Date.now() - started} ms after starting it`);
    theirs.close();
    expect(await elsewhere.remove(elsewhere.getState().signIns[0]!.id)).toBe(true);
    await elsewhere.sayGoodbye();
    expect(there.stored.has("farewells")).toBe(false);
    live.close();
  });

  it("renews the session, several requests at once, and says goodbye without a network", async () => {
    const [first] = signIns.getState().signIns;
    const before = phone.stored.get(`tokens.${first!.id}`);
    // This phone believes the hour is over; the server renews all the same.
    clock = 3_700_000 - 3_100_000;
    await Promise.all([store.refresh(), store.refresh(), store.show({ kind: "starred" }, true)]);
    await until("the renewal", () => phone.stored.get(`tokens.${first!.id}`) !== before);
    await store.refresh();
    expect(store.getState().list.error).toBeUndefined();
    expect(signIns.getState().signIns.every((item) => item.ended === undefined)).toBe(true);
    clock = 0;

    phone.online = false;
    expect(await signIns.remove(first!.id)).toBe(true);
    expect(phone.held.size).toBe(1);
    phone.online = true;
    await signIns.sayGoodbye();
    expect(phone.stored.has("farewells")).toBe(false);
  });
});
