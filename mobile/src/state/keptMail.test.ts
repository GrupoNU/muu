import { ApiError } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import type { Email } from "@muu/core/mail/types";

import { Keeper, type Owner } from "../store/keeper";
import { emailOf, MailServer } from "../test/mailServer";
import { Databases } from "../test/ownDatabases";
import { MemoryStores } from "../test/stores";
import { accountKey, type AccountKey } from "./accounts";
import { KeptMails } from "./keptMail";
import { makeRow, type Row } from "./rows";
import type { Acted, MailSource, Outcome, Page } from "./source";
import { INBOX } from "./view";

const SERVER = "https://mail.example.com";
const START = Date.parse("2026-12-30T12:00:00Z");
const DONE: Outcome = { refused: [], missed: [], folderGone: false, lost: false };
const OFFLINE = new ApiError("network", "offline");

const refOf = (signInId: string): { signInId: string; server: string; accountId: string } => ({ signInId, server: SERVER, accountId: "a1" });
const keyOf = (signInId: string): AccountKey => accountKey(refOf(signInId));
const ids = (rows: readonly Row[]): readonly string[] => rows.map(({ latest }) => latest.id);
const turn = async (isDone: () => boolean = () => true): Promise<void> => {
  const until = Date.now() + 10_000;
  do {
    await new Promise((resolve) => setImmediate(resolve));
    if (Date.now() > until) throw new Error("It did not come to that");
  } while (!isDone());
};

const phones: Phone[] = [];
afterEach(async () => {
  for (const { mails } of phones.splice(0)) mails.close();
  await turn();
});

/** The keeper of the app, its stores and its databases, with servers in memory. */
class Phone {
  readonly stores = new MemoryStores();
  readonly databases = new Databases(this.stores);
  owners: Owner[];
  readonly keeper: Keeper;
  readonly mails: KeptMails;
  readonly heard: AccountKey[] = [];
  writes = 0;
  private names = 0;

  constructor(signIns: readonly string[]) {
    this.owners = signIns.map((id) => ({ id, server: SERVER, address: `${id}@example.com`, ended: false, canHear: true, accounts: [{ id: "a1", address: `${id}@example.com` }] }));
    this.databases.before = () => {
      this.writes += 1;
      return Promise.resolve();
    };
    this.keeper = new Keeper({
      stores: this.stores,
      driver: this.databases.driver,
      random: () => `store${(this.names += 1)}`,
      now: () => START,
      owners: () => this.owners,
      remember: (id, change) => {
        this.owners = this.owners.map((one) => (one.id === id ? { ...one, ...change } : one));
        return Promise.resolve();
      },
    });
    this.mails = new KeptMails({ keeper: this.keeper, now: () => START, timer: () => undefined, onHeard: (key) => this.heard.push(key) });
    phones.push(this);
  }

  async start(): Promise<this> {
    await this.keeper.start();
    for (const { id } of this.owners) await this.keeper.listed(id, [{ id: "a1", address: `${id}@example.com` }]);
    this.mails.setFront(true);
    return this;
  }

  /** The list of an account, over a server whose session is open. */
  async keep(signInId: string, server: MailServer, network = new Network(server)): Promise<MailSource> {
    const session = await server.session();
    const client = { currentSession: session, call: (calls: never, _using: never, signal: AbortSignal) => server.call(calls, signal), fetchSession: () => server.session() } as unknown as JmapClient;
    return this.mails.keep({ account: { key: keyOf(signInId), ref: refOf(signInId) }, client, source: network, mailboxes: () => [] });
  }

  async equal(signInId: string): Promise<void> {
    await turn(() => this.mails.status(keyOf(signInId))?.phase === "equal");
  }
}

/** The server as the list asks it today. */
class Network implements MailSource {
  asked = 0;
  constructor(private readonly server: MailServer) {}
  page(): Promise<Page> {
    this.asked += 1;
    if (this.server.fault() !== undefined) return Promise.reject(OFFLINE);
    const inbox = this.server.data.folders[0]?.id;
    const rows = this.server.live().filter(({ folder }) => folder === inbox).sort((a, b) => b.second - a.second).map((message) => makeRow("network" as AccountKey, emailOf(message), []));
    return Promise.resolve({ rows, position: rows.length, more: false });
  }
  act(_wishes: unknown, before: readonly Email[]): Acted {
    return { id: 1, reversible: true, settled: turn().then(() => this.move(before.map(({ id }) => id), 1)) };
  }
  undo(): Promise<Outcome> {
    return turn().then(() => this.move(this.server.live().map(({ id }) => id), 0));
  }
  marks(): Promise<readonly never[]> {
    return Promise.resolve([]);
  }
  again(): Promise<ReadonlyMap<string, Row>> {
    return Promise.resolve(new Map());
  }
  private move(which: readonly string[], to: number): Outcome {
    this.server.change((touch) => {
      for (const message of this.server.live().filter(({ id }) => which.includes(id))) {
        message.folder = this.server.data.folders[to]!.id;
        touch(message);
      }
    });
    return DONE;
  }
}

function serverWith(count: number, server = new MailServer()): MailServer {
  server.now = () => START;
  const inbox = server.folder("Inbox", "inbox");
  server.folder("Archive", "archive");
  for (let n = 0; n < count; n += 1) server.add(inbox, START / 1000 - n);
  return server;
}

it("reads from the phone, and what was archived does not come back while the list is read again", async () => {
  const [phone, server] = [await new Phone(["ana"]).start(), serverWith(3)];
  const network = new Network(server);
  const source = await phone.keep("ana", server, network);
  await phone.equal("ana");
  const { rows } = await source.page(INBOX, undefined, 9);
  expect([rows.length, network.asked, rows[0]?.account]).toEqual([3, 0, keyOf("ana")]);

  await source.act([], rows[0]!.messages).settled;
  expect(ids((await source.page(INBOX, undefined, 9)).rows)).toEqual(ids(rows).slice(1));
  await source.undo(1);
  expect(ids((await source.page(INBOX, undefined, 9)).rows)).toEqual(ids(rows));
  expect(network.asked).toBe(0);

  // The round could not be: the server is asked, and the phone does not show what it has.
  await source.act([], rows[0]!.messages).settled;
  server.fault = () => "before";
  await expect(source.page(INBOX, undefined, 9)).rejects.toBe(OFFLINE);
  server.fault = () => undefined;
  expect(ids((await source.page(INBOX, undefined, 9)).rows)).toEqual(ids(rows).slice(1));
  expect(network.asked).toBe(2);
  // Any round that ends after that has it.
  phone.mails.setFront(false);
  phone.mails.setFront(true);
  await turn(() => phone.heard.length === 2);
  expect(ids((await source.page(INBOX, undefined, 9)).rows)).toEqual(ids(rows).slice(1));
  expect(network.asked).toBe(2);
});

it("a search is a question for the server, and does not wait for any round", async () => {
  const [phone, server] = [await new Phone(["ana"]).start(), serverWith(2)];
  const network = new Network(server);
  const source = await phone.keep("ana", server, network);
  await phone.equal("ana");
  let go = (): void => undefined;
  server.before = () => new Promise((resolve) => (go = resolve));
  source.heed?.();
  expect((await source.page({ kind: "search", text: "x", everyAccount: false } as never, undefined, 9)).rows[0]?.account).toBe("network");
  expect(network.asked).toBe(1);
  go();
});

it("news of the server are in the page that comes after them, and coming back to the screen is told", async () => {
  const [phone, server] = [await new Phone(["ana"]).start(), serverWith(1)];
  const source = await phone.keep("ana", server);
  await phone.equal("ana");
  expect(phone.heard).toEqual([keyOf("ana")]);
  server.change(() => server.add(server.data.folders[0]!.id, START / 1000 + 1));
  source.heed?.();
  expect((await source.page(INBOX, undefined, 9)).rows).toHaveLength(2);
  phone.mails.setFront(false);
  phone.mails.setFront(true);
  await turn(() => phone.heard.length === 2);
});

it("against a server without the contract there is nothing kept, nor when it loses it later", async () => {
  const phone = await new Phone(["ana"]).start();
  const old = serverWith(2, new MailServer("old"));
  const network = new Network(old);
  expect(await phone.keep("ana", old, network)).toBe(network);
  expect([phone.mails.status(keyOf("ana")), phone.writes]).toEqual([undefined, 0]);

  const server = serverWith(2);
  const source = await phone.keep("ana", server, new Network(server));
  await phone.equal("ana");
  const [message] = server.live();
  await phone.mails.reading(keyOf("ana"))!.read([emailOf(message!)]);
  await turn();
  const { writes } = phone;
  const session = server.session.bind(server);
  server.session = async () => ({ ...(await session()), capabilities: { "https://github.com/GrupoNU/muu/ns/prefs": {} } });
  server.epoch = "none";
  source.heed?.();
  await turn(() => phone.mails.status(keyOf("ana"))?.trouble === "oldServer");
  expect(phone.mails.status(keyOf("ana"))?.oldServer).toBe(true);
  expect((await source.page(INBOX, undefined, 9)).rows[0]?.account).toBe("network");
  expect(phone.writes).toBe(writes);
  // Nor is the text that was here given: nobody knows how it cleans now.
  expect(phone.mails.reading(keyOf("ana"))?.folders).toHaveLength(2);
  server.fault = () => "before";
  expect((await phone.mails.reading(keyOf("ana"))!.read([emailOf(message!)])).texts.size).toBe(0);
});

it("there is one for each account: the one before is closed, and writes nothing more", async () => {
  const [phone, server] = [await new Phone(["ana"]).start(), serverWith(300)];
  server.isDeaf = true;
  await phone.keep("ana", server);
  await turn(() => phone.writes > 1);
  const other = serverWith(2);
  await phone.keep("ana", other);
  server.requests = [];
  await turn(() => phone.mails.status(keyOf("ana"))?.phase === "equal" || phone.mails.status(keyOf("ana"))?.trouble !== undefined);
  for (let n = 0; n < 20; n += 1) await turn();
  // The one that was on its way, and no other.
  expect(server.requests.length).toBeLessThanOrEqual(1);
});

it("two sign-ins with the same account id do not share a message, and one that ends leaves the other", async () => {
  const phone = await new Phone(["ana", "eva"]).start();
  const [ana, eva] = [await phone.keep("ana", serverWith(2)), await phone.keep("eva", serverWith(0))];
  for (const id of ["ana", "eva"]) await phone.equal(id);
  expect((await ana.page(INBOX, undefined, 9)).rows).toHaveLength(2);
  expect((await eva.page(INBOX, undefined, 9)).rows).toHaveLength(0);
  phone.mails.close("ana");
  expect([phone.mails.status(keyOf("ana")), phone.mails.status(keyOf("eva"))?.phase]).toEqual([undefined, "equal"]);
});

describe("in the middle of a round, with a server that answers although it is cut", () => {
  /** A phone that is filling itself, stopped at a request. */
  async function filling(): Promise<{ phone: Phone; server: MailServer; go: () => void; source: MailSource }> {
    const [phone, server] = [await new Phone(["ana"]).start(), serverWith(600)];
    server.isDeaf = true;
    let go = (): void => undefined;
    server.before = () => (server.requests.length < 3 ? Promise.resolve() : new Promise((resolve) => (go = resolve)));
    const source = await phone.keep("ana", server);
    await turn(() => server.requests.length === 3 && phone.writes > 2);
    for (let n = 0; n < 5; n += 1) await turn();
    return { phone, server, go: () => { go(); }, source };
  }
  const rest = async (): Promise<void> => {
    for (let n = 0; n < 30; n += 1) await turn();
  };

  it.each([
    ["the session ends", (phone: Phone) => {
      phone.owners = phone.owners.map((one) => ({ ...one, ended: true }));
      return phone.keeper.ended("ana");
    }],
    ["an order erases everything", async (phone: Phone) => {
      const [owner] = phone.owners;
      const erasure = await phone.keeper.order(owner!, "wipe");
      phone.owners = [];
      await phone.keeper.carryOut(erasure);
    }],
    ["the same person enters again", (phone: Phone) => phone.keeper.release("ana", true)],
  ])("%s: nothing is written any more", async (_name, end) => {
    const { phone, server, go } = await filling();
    await end(phone);
    const { writes } = phone;
    const { length } = server.requests;
    go();
    await rest();
    expect([phone.writes, phone.mails.status(keyOf("ana"))]).toEqual([writes, undefined]);
    expect(server.requests.length).toBeLessThanOrEqual(length + 1);
    expect([phone.databases.open, phone.databases.strays]).toEqual([0, []]);
  });

  it("the copy is erased: what was on its way is thrown away, and it begins again from nothing", async () => {
    const { phone, server, go } = await filling();
    await phone.keeper.eraseMail("ana", "a1");
    expect(phone.mails.status(keyOf("ana"))?.phase).toBe("empty");
    server.before = () => Promise.resolve();
    go();
    await phone.equal("ana");
    const { rows } = await phone.keep("ana", server).then((source) => source.page(INBOX, undefined, 999));
    expect(rows).toHaveLength(600);
  });
});
