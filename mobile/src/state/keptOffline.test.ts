import { ActingServer } from "../test/actingServer";
import { keyOf, ActingPhone, overHttp, refOf, SERVER, START, turn } from "../test/actingPhone";
import type { Account } from "./accounts";
import { MailStore, type Connection } from "./mailStore";
import { INBOX } from "./view";

const KEY = keyOf("ana");
const ANA = "ana@example.com";
const account: Account = { key: KEY, ref: refOf("ana"), name: "Aurora", address: ANA, ownAddresses: [ANA], isPersonal: true, readOnly: false, brand: { primary: "#000000", onPrimary: "#ffffff" } };

const benches: Bench[] = [];
afterEach(async () => {
  for (const { store, phone } of benches.splice(0)) {
    store.close();
    await phone.close();
  }
});

/** The store behind the screens, over a phone that keeps its mail, as MailProvider will put them together. */
class Bench {
  readonly server = new ActingServer();
  readonly phone = new ActingPhone(["ana"]);
  store!: MailStore;

  constructor(count: number) {
    benches.push(this);
    const { server } = this;
    server.now = () => this.phone.now;
    const inbox = server.folder("Inbox", "inbox");
    server.folder("Archive", "archive");
    server.folder("Trash", "trash");
    for (let n = 0; n < count; n += 1) server.add(inbox, START / 1000 - n);
  }

  get connection(): Connection {
    return { signIn: { id: "ana", server: SERVER, status: "active" }, fetchImpl: overHttp(this.server, ANA), known: [account] } as unknown as Connection;
  }

  async open(): Promise<this> {
    await this.phone.start();
    this.store = new MailStore(() => Promise.resolve(), this.phone.mails);
    const { store } = this;
    this.phone.told = { onHeard: (key) => void store.reread(key), onReport: (key, report) => void store.report(key, report), onWaiting: (key) => { store.waitingChanged(key); } };
    await store.start([this.connection]);
    return this;
  }

  async restart(): Promise<void> {
    this.store.close();
    await this.phone.close();
    await this.open();
  }

  offline(): void {
    this.server.fault = () => "before";
  }

  async online(): Promise<void> {
    this.server.fault = () => undefined;
    this.phone.mails.networkChanged();
    await this.store.reopen();
  }

  get rows(): readonly (string | undefined)[] {
    return this.store.getState().list.rows.map(({ latest }) => latest.id);
  }

  folder(name: string): string {
    return this.server.data.folders.find((folder) => folder.name === name)!.id;
  }
}

it("opens without a network on the list of the phone, shows other views of it, and what is done there waits and leaves", async () => {
  const bench = await new Bench(3).open();
  await bench.phone.equal("ana");
  const { rows } = bench;
  expect(rows).toHaveLength(3);

  bench.offline();
  await bench.restart();
  const { store } = bench;
  expect([store.getState().list.status, bench.rows, store.getState().trouble]).toEqual(["ready", rows, { ana: { kind: "unreachable", error: "network" } }]);
  await store.act("archive", [store.getState().list.rows[0]!]);
  expect([bench.rows, store.getState().failure, store.getState().undo]).toMatchObject([rows.slice(1), undefined, { conversations: 1, reversible: true }]);
  await turn(() => store.getState().waiting[KEY]?.waiting === 1);
  expect([store.unsentOf("ana"), store.unsentOf("eva")]).toEqual([1, 0]);
  await store.show({ kind: "mailbox", mailboxId: bench.folder("Archive") });
  expect([bench.rows, store.getState().list.error]).toEqual([rows.slice(0, 1), undefined]);

  // The session opens again, and the way back is still there.
  await bench.online();
  await bench.phone.equal("ana");
  expect(bench.server.did.map(({ what }) => what)).toEqual(["Inbox to Archive"]);
  await store.undo();
  await store.show(INBOX);
  expect(bench.rows).toEqual(rows);
  await bench.phone.equal("ana");
  expect([bench.server.did.map(({ what }) => what), store.getState().waiting[KEY]?.waiting]).toEqual([["Inbox to Archive", "Archive to Inbox"], 0]);
});

it("what its server refused is on the list again, and it is said, although it was asked for days before", async () => {
  const bench = await new Bench(3).open();
  await bench.phone.equal("ana");
  const { rows, store } = bench;
  bench.offline();
  await store.act("archive", [store.getState().list.rows[0]!]);
  bench.server.refuses = () => ({ type: "forbidden" });
  await bench.online();
  await bench.phone.equal("ana");
  await turn(() => store.getState().failure !== undefined && bench.rows.length === 3);
  expect([bench.rows, store.getState().failure, store.getState().undo]).toMatchObject([rows, { kind: "refused", refused: 1, done: 0 }, undefined]);
});

it("news of the server reach the screen once the phone has them, and nothing is asked for twice", async () => {
  const bench = await new Bench(3).open();
  await bench.phone.equal("ana");
  const { store, server } = bench;
  server.change(() => server.add(bench.folder("Inbox"), START / 1000 + 9));
  await store.hear(KEY);
  await turn(() => bench.rows.length === 4);
  expect(server.requests.some((names) => names.includes("Email/query") && server.requests.indexOf(names) > server.requests.length - 4)).toBe(false);
});

it("a phone with nothing kept waits for its server, as before", async () => {
  const bench = new Bench(2);
  bench.offline();
  await bench.open();
  expect(bench.store.getState()).toMatchObject({ list: { status: "loading" }, trouble: { ana: { kind: "unreachable" } } });
  await bench.online();
  expect(bench.rows).toHaveLength(2);
});
