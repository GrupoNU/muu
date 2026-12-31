import { DiskSealed } from "../test/sealed";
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

describe("a search", () => {
  const found = (bench: Bench) => bench.store.getState().list;
  const all = async (count: number): Promise<Bench> => {
    const bench = new Bench(count);
    let names = 0;
    bench.phone.extra = { sealed: { files: new DiskSealed(), random: () => `file${(names += 1)}` } };
    await bench.open();
    await bench.phone.equal("ana");
    // Their texts too.
    for (let reads = -1; reads !== bench.server.reads; ) {
      ({ reads } = bench.server);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return bench;
  };

  it("is for the server while it answers, and nothing says that it was the phone", async () => {
    const bench = await all(3);
    await bench.store.search(bench.store.searchFor("about"));
    expect([bench.rows.length, found(bench).onPhone, found(bench).isPartlyOnPhone]).toEqual([3, undefined, false]);
    // Only the phone looks for the beginning of a word: with a connection it is as it always was.
    await bench.store.search(bench.store.searchFor("abou"));
    expect(bench.rows).toEqual([]);
  });

  it("without a connection is for the phone: it says what it looked through, marks the words, and what waits is on it", async () => {
    const bench = await all(4);
    const { store, rows } = bench;
    bench.offline();
    await bench.restart();
    const view = bench.store.searchFor("abou");
    expect(bench.store.canSearchHere(view)).toBe(true);
    await bench.store.search(view);
    expect(store).not.toBe(bench.store);
    expect([found(bench).status, bench.rows, found(bench).error]).toEqual(["ready", rows, undefined]);
    expect(found(bench).onPhone).toEqual({ since: null, textSince: null, leavesSpamOut: false, cannot: [] });
    await turn(() => Object.keys(bench.store.getState().marks).length === 4);
    expect(Object.values(bench.store.getState().marks)[0]?.subject).toContain("<mark>About</mark>");

    await bench.store.act("delete", [found(bench).rows[1]!]);
    await bench.store.act("star", [found(bench).rows[0]!]);
    await bench.store.search(bench.store.searchFor("about"));
    expect(bench.rows).toEqual([rows[0], rows[2], rows[3]]);
    await bench.store.search(bench.store.searchFor("about is:starred"));
    expect(bench.rows).toEqual([rows[0]]);
    await bench.store.search(bench.store.searchFor("in:trash about"));
    expect(bench.rows).toEqual([rows[1]]);
    // A filter alone looks in all the mail, whatever the server that did not answer does.
    await bench.store.search(bench.store.searchFor("is:starred"));
    expect(bench.rows).toEqual([rows[0]]);
  });

  it("looks in the text of the messages too", async () => {
    const bench = await all(3);
    bench.offline();
    await bench.store.search(bench.store.searchFor('"by"'));
    expect(bench.rows).toHaveLength(3);
    await turn(() => Object.keys(bench.store.getState().marks).length === 3);
    expect(Object.values(bench.store.getState().marks).every(({ preview }) => preview?.includes("<mark>by</mark>") === true)).toBe(true);
  });

  it("that finds nothing on the phone says that it looked there, and one that the phone cannot answer says why", async () => {
    const bench = await all(2);
    bench.offline();
    await bench.store.search(bench.store.searchFor("zorzal"));
    expect(found(bench)).toMatchObject({ status: "ready", rows: [], more: false, onPhone: { since: null, cannot: [] } });
    await bench.store.search(bench.store.searchFor("about cc:bea"));
    expect(found(bench)).toMatchObject({ status: "ready", rows: [], more: false, onPhone: { cannot: ["cc"] } });
  });

  it("goes on by pages on the phone that began it, and with the server only when somebody asks", async () => {
    const bench = await all(70);
    const { rows } = bench;
    bench.offline();
    await bench.store.search(bench.store.searchFor("abou"));
    const first = bench.rows;
    expect([first.length < 70, found(bench).more]).toEqual([true, true]);
    await bench.online();
    while (found(bench).more) await bench.store.loadMore();
    expect(bench.rows).toHaveLength(70);
    expect(bench.rows.slice(0, rows.length)).toEqual(rows);
    // News do not put the server's list in the place of the one that is being read.
    bench.server.change(() => bench.server.add(bench.folder("Inbox"), START / 1000 + 9));
    await bench.store.hear(KEY);
    await turn(() => bench.rows.length === 71);
    expect(found(bench).onPhone).toBeDefined();
    await bench.store.refresh();
    expect([bench.rows, found(bench).onPhone]).toEqual([[], undefined]);
  });

  it("that the server began goes on with the phone when the connection goes, and repeats none", async () => {
    const bench = await all(70);
    await bench.store.search(bench.store.searchFor("about"));
    expect(found(bench).onPhone).toBeUndefined();
    const first = bench.rows;
    bench.offline();
    while (found(bench).more) await bench.store.loadMore();
    expect([bench.rows.slice(0, first.length), bench.rows.length, new Set(bench.rows).size]).toEqual([first, 70, 70]);
    expect(found(bench).onPhone).toBeDefined();
  });

  it("of before never comes under a newer one", async () => {
    const bench = await all(3);
    bench.offline();
    const slow = bench.store.search(bench.store.searchFor("about"));
    const newer = bench.store.search(bench.store.searchFor("zorzal"));
    await Promise.all([slow, newer]);
    await turn();
    expect([bench.rows, bench.store.getState().marks]).toEqual([[], {}]);
  });

  it("with a session that ended, gives nothing of the phone", async () => {
    const bench = await all(3);
    bench.offline();
    await bench.store.search(bench.store.searchFor("about"));
    expect(bench.rows).toHaveLength(3);
    bench.phone.mails.close("ana");
    await bench.store.search(bench.store.searchFor("about "));
    expect(found(bench)).toMatchObject({ status: "failed", rows: [] });
  });

  it("with what was done here on what the server found", async () => {
    const bench = await all(3);
    const { rows, store } = bench;
    bench.server.refuses = () => ({ type: "serverFail" });
    await store.act("delete", [found(bench).rows[0]!]);
    await store.act("star", [found(bench).rows[0]!]);
    await store.search(store.searchFor("about"));
    expect(found(bench).onPhone).toBeUndefined();
    expect(bench.rows).toEqual(rows.slice(1));
    expect(found(bench).rows[0]?.latest.keywords?.$flagged).toBe(true);
  });
});
