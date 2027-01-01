import { START, turn } from "../test/actingPhone";
import { StoreError } from "../store/db";
import { KEY, KeptApp } from "../test/keptApp";
import { SEARCH_PATIENCE_MS } from "./storedPages";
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

  it("that began on the phone gives nothing more of it when the session ends, nor the words of its texts", async () => {
    const bench = await all(70);
    bench.offline();
    const source = bench.source;
    const view = bench.store.searchFor("about");
    const first = await source.page(view, undefined, 20);
    expect([first.rows.length, first.onPhone === undefined, (await source.marks(view, first.rows, true)).length]).toEqual([20, false, 20]);
    const next = { row: first.rows.at(-1), position: first.position };
    // It ends while the disk is being read.
    const { copy } = bench;
    const search = copy.search.bind(copy);
    const texts = copy.contents.texts.bind(copy.contents);
    const isShut = jest.spyOn(bench.sync, "isShut", "get");
    const searching = jest.spyOn(copy, "search").mockImplementation(async (...asked) => {
      const found = await search(...asked);
      isShut.mockReturnValue(true);
      return found;
    });
    await expect(source.page(view, next, 20, true)).rejects.toMatchObject({ kind: "network" });
    isShut.mockReturnValue(false);
    await expect(source.page(view, next, 20)).rejects.toMatchObject({ kind: "network" });
    const reading = jest.spyOn(copy.contents, "texts").mockImplementation(async (...asked) => {
      const found = await texts(...asked);
      isShut.mockReturnValue(true);
      return found;
    });
    isShut.mockReturnValue(false);
    expect(await source.marks(view, first.rows, true)).toEqual([]);
    // And before.
    searching.mockClear();
    reading.mockClear();
    await expect(source.page(view, next, 20, true)).rejects.toMatchObject({ kind: "network" });
    expect(await source.marks(view, first.rows, true)).toEqual([]);
    expect([searching.mock.calls, reading.mock.calls]).toEqual([[], []]);
  });

  it("that the phone could not make is not said to be a lack of connection", async () => {
    const bench = await all(2);
    bench.offline();
    const searching = jest.spyOn(bench.copy, "search").mockRejectedValue(new StoreError("unknown"));
    await bench.store.search(bench.store.searchFor("about"));
    expect(found(bench)).toMatchObject({ status: "failed", rows: [], isPhoneBroken: true });
    // A copy that is not there any more is not broken: there is nothing here.
    searching.mockRejectedValue(new StoreError("closed"));
    await bench.store.search(bench.store.searchFor("about "));
    expect(found(bench)).toMatchObject({ status: "failed", error: "network", isPhoneBroken: false });
  });

  it("is drawn once, with what was looked for marked in it", async () => {
    const bench = await all(3);
    bench.offline();
    const drawn: number[] = [];
    const stop = bench.store.subscribe(() => {
      const { view, list, marks } = bench.store.getState();
      if (view.kind === "search" && list.status === "ready") drawn.push(Object.keys(marks).length);
    });
    await bench.store.search(bench.store.searchFor("abou"));
    stop();
    expect(drawn[0]).toBe(3);
  });

  describe("with a network that does not end", () => {
    const hang = (bench: KeptApp): void => {
      bench.server.before = () => new Promise(() => undefined);
    };

    it("is answered by the phone after a while, and a late answer of the server changes nothing", async () => {
      const bench = await all(3);
      let go = (): void => undefined;
      bench.server.before = () => new Promise((resolve) => { go = resolve; });
      const asked = bench.store.search(bench.store.searchFor("abou"));
      await turn();
      await bench.phone.pass(SEARCH_PATIENCE_MS - 1);
      expect(found(bench).status).toBe("loading");
      await bench.phone.pass(1);
      await asked;
      expect([bench.rows.length, found(bench).onPhone !== undefined]).toEqual([3, true]);
      go();
      await turn();
      expect([bench.rows.length, found(bench).onPhone !== undefined]).toEqual([3, true]);
    });

    it("does not wait again to hear what nobody answered a moment ago, and asks when somebody does", async () => {
      const bench = await all(3);
      bench.offline();
      await bench.sync.hear();
      const { requests } = bench.server;
      const before = requests.length;
      await bench.store.search(bench.store.searchFor("abou"));
      expect([bench.rows.length, found(bench).onPhone !== undefined, requests.slice(before)]).toEqual([3, true, []]);
      await bench.online();
      expect(await bench.sync.hear()).toBe(true);
      await bench.store.search(bench.store.searchFor("about"));
      expect([bench.rows.length, found(bench).onPhone]).toEqual([3, undefined]);
    });

    it("goes on waiting for what only the server can answer, and for a folder that is not a search", async () => {
      const bench = await all(3);
      hang(bench);
      void bench.store.search(bench.store.searchFor("about cc:bea"));
      await turn();
      await bench.phone.pass(2 * SEARCH_PATIENCE_MS);
      await turn();
      expect(found(bench).status).toBe("loading");
    });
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
