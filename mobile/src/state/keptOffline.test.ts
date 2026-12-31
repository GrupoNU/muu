import { START, turn } from "../test/actingPhone";
import { KEY, KeptApp } from "../test/keptApp";
import { INBOX } from "./view";

const benches: KeptApp[] = [];
const make = (count: number): KeptApp => {
  const bench = new KeptApp(count);
  benches.push(bench);
  return bench;
};
afterEach(async () => {
  for (const bench of benches.splice(0)) await bench.end();
});

it("opens without a network on the list of the phone, shows other views of it, and what is done there waits and leaves", async () => {
  const bench = await make(3).open();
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
  const bench = await make(3).open();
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
  const bench = await make(3).open();
  await bench.phone.equal("ana");
  const { store, server } = bench;
  server.change(() => server.add(bench.folder("Inbox"), START / 1000 + 9));
  await store.hear(KEY);
  await turn(() => bench.rows.length === 4);
  expect(server.requests.some((names) => names.includes("Email/query") && server.requests.indexOf(names) > server.requests.length - 4)).toBe(false);
});

it("a phone with nothing kept waits for its server, as before", async () => {
  const bench = make(2);
  bench.offline();
  await bench.open();
  expect(bench.store.getState()).toMatchObject({ list: { status: "loading" }, trouble: { ana: { kind: "unreachable" } } });
  await bench.online();
  expect(bench.rows).toHaveLength(2);
});

describe("a search", () => {
  const found = (bench: KeptApp) => bench.store.getState().list;
  const all = (count: number): Promise<KeptApp> => make(count).withTexts();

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
    await bench.restart();
    await bench.store.search(bench.store.searchFor("abou"));
    const first = bench.rows;
    expect([first.length < 70, found(bench).more]).toEqual([true, true]);
    // The session opens again, and with it everything on the screen is read.
    await bench.online();
    expect([bench.rows, found(bench).onPhone === undefined]).toEqual([first, false]);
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
    // None that the server would not give.
    await store.search(store.searchFor("abou"));
    expect([bench.rows, found(bench).onPhone]).toEqual([[], undefined]);
  });
});
