import { destroyMessages } from "@muu/core/mail/write";

import { demoConnections } from "../demo/connections";
import type { AccountKey } from "./accounts";
import { mergePages, MailStore, PAGE_SIZE, type Connection } from "./mailStore";
import { isRowStarred, isRowUnread, makeRow, type Row } from "./rows";

/** Closed with its test. One whose server does not answer asks again for ever, and Jest would not end. */
const stores: MailStore[] = [];
class TestStore extends MailStore {
  constructor(...options: ConstructorParameters<typeof MailStore>) {
    super(...options);
    stores.push(this);
  }
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const NOW = Date.now();

async function start(olderCount = 60): Promise<{ store: MailStore; links: Connection[] }> {
  const links = [...demoConnections(NOW, olderCount)];
  const store = new TestStore();
  await store.start(links);
  return { store, links };
}

/** Asks again at once. */
const patient = (): MailStore => new TestStore(() => Promise.resolve());
const subjects = (store: MailStore, count = 4): (string | null | undefined)[] =>
  store.getState().list.rows.slice(0, count).map((row) => row.latest.subject);
const unread = (store: MailStore): number | undefined => {
  const state = store.getState();
  return state.mail[state.active!]?.mailboxes.find((mailbox) => mailbox.role === "inbox")?.unreadThreads;
};
/** Fails the writes of one server from now on. */
function breakWrites(links: Connection[]): { active: boolean } {
  const broken = { active: false };
  const original = links[0]!.fetchImpl;
  links[0] = {
    ...links[0]!,
    fetchImpl: (input, init) =>
      broken.active && typeof init?.body === "string" && init.body.includes("Email/set")
        ? Promise.reject(new TypeError("offline"))
        : original(input, init),
  };
  return broken;
}

describe("starting", () => {
  it("opens every account and shows the first one's inbox", async () => {
    const { store } = await start();
    const state = store.getState();
    expect(state.accounts.map((account) => account.name)).toEqual([
      "Aurora Arquitectura",
      "Cooperativa Litoral",
    ]);
    expect(state.accounts[0]?.brand.primary).toBe("#a63f0c");
    expect(subjects(store, 2)).toEqual(["Re: Planos de la casa Rivas", "Presupuesto de imprenta"]);
    expect(state.list.rows[0]?.messages).toHaveLength(3);
    expect(state.mail[state.active!]?.labels.map((label) => label.name)).toEqual(["Clientes", "Obras"]);
  });

  it("says so when a server cannot be reached", async () => {
    const store = new TestStore();
    await store.start(
      demoConnections(NOW, 0).map((link) => ({
        ...link,
        fetchImpl: () => Promise.reject(new TypeError("offline")),
      })),
    );
    expect(store.getState()).toMatchObject({ ready: false, startError: "network" });
  });
});

describe("somebody signs in and its server does not answer", () => {
  const known = (link: Connection): Connection => {
    const ref = { server: link.signIn.server, signInId: link.signIn.id, accountId: "" };
    return { ...link, known: [{ key: `new|${link.signIn.id}` as AccountKey, ref, name: "ana@x", address: "ana@x", ownAddresses: ["ana@x"], isPersonal: true, readOnly: false, brand: { primary: "#000000" } }] };
  };

  it.each([1, 0])("is there all the same, says why, and opens in its place (with %i others)", async (others) => {
    const links = demoConnections(NOW, 0);
    const [first, second] = [links[0]!, links[1]!];
    const store = new TestStore();
    if (others === 1) await store.start([first]);
    else await store.start([]);
    let isDown = true;
    await store.add(known({ ...second, fetchImpl: (input, init) => (isDown ? Promise.reject(new TypeError("offline")) : second.fetchImpl(input, init)) }));
    const { accounts, active, trouble } = store.getState();
    expect(accounts.map(({ ref }) => ref.signInId)).toEqual([...(others === 1 ? [first.signIn.id] : []), second.signIn.id]);
    expect(active).toBe(`new|${second.signIn.id}`);
    expect(trouble[second.signIn.id]).toMatchObject({ kind: "unreachable" });
    expect(store.getState().ready).toBe(true);
    isDown = false;
    await store.reopen();
    const now = store.getState();
    expect(now.accounts.some(({ key }) => key.startsWith("new|"))).toBe(false);
    expect(now.accounts.find(({ key }) => key === now.active)?.ref.signInId).toBe(second.signIn.id);
    expect(now.list.rows.length).toBeGreaterThan(0);
  });

  it("takes the place of the one it was before", async () => {
    const [first, second] = demoConnections(NOW, 0) as [Connection, Connection];
    const store = new TestStore();
    await store.start([first, second]);
    await store.add(known({ ...first, signIn: { ...first.signIn, id: "again" }, fetchImpl: () => Promise.reject(new TypeError("offline")) }), first.signIn.id);
    expect(store.getState().accounts.map(({ ref }) => ref.signInId)).toEqual(expect.arrayContaining(["again", second.signIn.id]));
    expect(store.getState().accounts[0]?.ref.signInId).toBe("again");
    expect(store.getState().accounts.some(({ ref }) => ref.signInId === first.signIn.id)).toBe(false);
  });
});

describe("news from the server", () => {
  it("draws again only what changed, and leaves the older rows where they were", async () => {
    const { store } = await start(120);
    await store.loadMore();
    const { rows } = store.getState().list;
    const { mail, active } = store.getState();
    await store.hear(active!);
    expect(store.getState().list.rows).toHaveLength(rows.length);
    expect(store.getState().list.rows.every((row, index) => row === rows[index])).toBe(true);
    expect(store.getState().mail[active!]).toBe(mail[active!]);
    while (store.getState().list.more) await store.loadMore();
    const keys = store.getState().list.rows.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("waits for a change of ours to get there, and does not bring back what left", async () => {
    const { store } = await start();
    const [first] = store.getState().list.rows;
    const work = store.act("archive", [first!]);
    await store.hear(store.getState().active!);
    expect(store.getState().list.rows.some((row) => row.key === first!.key)).toBe(false);
    await work;
    expect(store.getState().list.rows.some((row) => row.key === first!.key)).toBe(false);
  });
});

describe("one account in trouble", () => {
  it("leaves the list with every inbox, and the other account as it was", async () => {
    const { store, links } = await start();
    await store.show({ kind: "allInboxes" });
    const [first, second] = store.getState().accounts;
    store.setTrouble(links[0]!.signIn.id, { kind: "ended", reason: "password_changed", erased: false });
    const keys = new Set(store.getState().list.rows.map((row) => row.account));
    expect(keys).toEqual(new Set([second!.key]));
    expect(store.getState().accounts.map(({ key }) => key)).toEqual([first!.key, second!.key]);
    await store.refresh();
    expect(new Set(store.getState().list.rows.map((row) => row.account))).toEqual(new Set([second!.key]));
  });
});

describe("what sending needs of an account", () => {
  it("is its own, and nothing while it cannot be used", async () => {
    const links = demoConnections(Date.now(), 3);
    const store = new TestStore();
    await store.start(links);
    const [first, second] = store.getState().accounts;
    expect(store.reach(first!.ref)?.identities.map(({ email }) => email)).toEqual([first!.address]);
    expect(store.reach(second!.ref)?.identities.map(({ email }) => email)).toEqual([second!.address]);
    // The same account id at another server is another account.
    expect(store.reach({ ...first!.ref, server: "https://other.example" })).toBeUndefined();
    store.setTrouble(first!.ref.signInId, { kind: "blocked", code: "suspended" });
    expect(store.reach(first!.ref)).toBeUndefined();
    expect(store.reach(second!.ref)).toBeDefined();
  });
});

describe("paging", () => {
  it("brings older conversations without repeating or skipping any", async () => {
    const { store } = await start(120);
    expect(store.getState().list.rows).toHaveLength(PAGE_SIZE);
    // Two leave the folder before the next page is asked for.
    await store.act("archive", store.getState().list.rows.slice(0, 2));
    while (store.getState().list.more) await store.loadMore();
    const keys = store.getState().list.rows.map((row) => row.key);
    const total = store.mailboxes(store.getState().active!).find((m) => m.role === "inbox")?.totalThreads;
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(total!);
  });
});

describe("all inboxes", () => {
  it("shows both accounts, newest first", async () => {
    const { store } = await start();
    await store.show({ kind: "allInboxes" });
    expect(subjects(store, 3)).toEqual([
      "Re: Planos de la casa Rivas",
      "Pedido de semillas: falta tu visto",
      "Presupuesto de imprenta",
    ]);
  });

  it("holds back what an account with more mail could still land above", () => {
    const row = (account: string, day: number): Row =>
      makeRow(
        account as AccountKey,
        { id: `${account}${day}`, receivedAt: `2026-12-${day}T00:00:00Z` },
        [],
      );
    const ids = mergePages([
      { rows: [row("a", 23), row("a", 20)], more: true },
      { rows: [row("b", 22), row("b", 19)], more: false },
    ]).map((merged) => merged.latest.id);
    expect(ids).toEqual(["a23", "b22", "a20"]);
  });
});

describe("archiving", () => {
  it("leaves at once, can be undone, and moves the counter both ways", async () => {
    const { store } = await start();
    const [first] = store.getState().list.rows;
    const done = store.act("archive", [first!]);
    expect(subjects(store, 1)).toEqual(["Presupuesto de imprenta"]);
    expect(store.getState().undo).toMatchObject({ verb: { kind: "archive" }, conversations: 1, messages: 2, reversible: true });
    await done;
    expect(unread(store)).toBe(2);

    await store.undo();
    expect(subjects(store, 1)).toEqual(["Re: Planos de la casa Rivas"]);
    expect(unread(store)).toBe(3);
    expect(store.getState().undo).toBeUndefined();
  });

  it("does not touch my replies, which live in Sent", async () => {
    const { store } = await start();
    const sent = async (): Promise<number> => {
      await store.show({ kind: "mailbox", mailboxId: "sent" }, true);
      return store.getState().list.rows.length;
    };
    const before = await sent();
    await store.show({ kind: "inbox" });
    await store.act("archive", [store.getState().list.rows[0]!]);
    expect(await sent()).toBe(before);
  });

  it("puts the row back when the server refuses", async () => {
    const links = [...demoConnections(NOW, 5)];
    const broken = breakWrites(links);
    const store = patient();
    await store.start(links);
    broken.active = true;
    await store.act("archive", [store.getState().list.rows[0]!]);
    expect(subjects(store, 1)).toEqual(["Re: Planos de la casa Rivas"]);
    expect(store.getState()).toMatchObject({ failedAction: 1, undo: undefined, failure: { kind: "unknown", undoing: false } });
    // Saying so is all that is left of it.
    await store.undo();
    expect(store.getState()).toMatchObject({ undo: undefined, acts: [] });
    expect(subjects(store, 1)).toEqual(["Re: Planos de la casa Rivas"]);
  });

  it("undoes into the folder even after looking elsewhere", async () => {
    const { store } = await start();
    await store.act("delete", [store.getState().list.rows[0]!]);
    await store.show({ kind: "mailbox", mailboxId: "trash" });
    expect(store.getState().list.rows).toHaveLength(1);
    await store.undo();
    expect(store.getState().list.rows).toHaveLength(0);
    await store.show({ kind: "inbox" });
    expect(subjects(store, 1)).toEqual(["Re: Planos de la casa Rivas"]);
  });

  describe("deleting twice", () => {
    /** The server does it, and its answer does not come. */
    const deaf = async () => {
      const links = [...demoConnections(NOW, 5)];
      const losing = { active: false };
      const original = links[0]!.fetchImpl;
      links[0] = {
        ...links[0]!,
        fetchImpl: async (input, init) => {
          const answer = await original(input, init);
          if (losing.active && typeof init?.body === "string" && init.body.includes("Email/set")) throw new TypeError("offline");
          return answer;
        },
      };
      const store = patient();
      await store.start(links);
      return { store, losing };
    };
    const inTrash = async (store: MailStore): Promise<(string | null | undefined)[]> => {
      await store.show({ kind: "mailbox", mailboxId: "trash" }, true);
      return subjects(store);
    };

    it("is why it is not left to destroy: a second one erases what the first moved", async () => {
      const { store } = await deaf();
      const { active, list } = store.getState();
      const client = store.client(active!)!;
      const { accountId } = store.account(active)!.ref;
      const ids = list.rows[0]!.messages.filter((email) => email.mailboxIds?.inbox === true).map(({ id }) => id);
      await destroyMessages(client, accountId, ids);
      expect(await inTrash(store)).toHaveLength(1);
      await destroyMessages(client, accountId, ids);
      expect(await inTrash(store)).toEqual([]);
    });

    it("leaves it in Trash, and believes the server when nobody answered", async () => {
      const { store, losing } = await deaf();
      const row = store.getState().list.rows[0]!;
      losing.active = true;
      await store.act("delete", [row]);
      // It was asked for three times, and the list says what the server has.
      expect(store.getState()).toMatchObject({ failedAction: 1, undo: undefined, failure: { kind: "unknown", readAgain: true } });
      expect(subjects(store, 1)).not.toEqual([row.latest.subject]);
      expect(await inTrash(store)).toEqual([row.latest.subject]);
      losing.active = false;
      await store.show({ kind: "inbox" });
      // Somebody who has it in front does it again.
      await store.act("delete", [row]);
      expect(store.getState().failedAction).toBe(1);
      expect(await inTrash(store)).toEqual([row.latest.subject]);
      // And it can still be undone.
      await store.undo();
      expect(await inTrash(store)).toEqual([]);
      await store.show({ kind: "inbox" });
      expect(subjects(store, 1)).toEqual([row.latest.subject]);
    });

    it("erases only from the Trash itself", async () => {
      const { store } = await deaf();
      const [row] = store.getState().list.rows;
      expect(store.erases([row!])).toBe(0);
      await store.act("delete", [row!]);
      await store.show({ kind: "mailbox", mailboxId: "trash" });
      // Of a conversation of three, the two that were in the inbox.
      expect(store.erases(store.getState().list.rows)).toBe(2);
      await store.act("delete", store.getState().list.rows);
      expect(await inTrash(store)).toEqual([]);
    });
  });

  it("offers no undo for what is gone for good", async () => {
    const { store } = await start();
    await store.act("delete", [store.getState().list.rows[0]!]);
    await store.show({ kind: "mailbox", mailboxId: "trash" });
    store.dismissUndo(store.getState().undo!.id);
    await store.act("delete", store.getState().list.rows);
    expect(store.getState().undo).toMatchObject({ reversible: false, messages: 2 });
    await store.undo();
    expect(store.getState().list.rows).toEqual([]);
  });
});

describe("one message of a conversation", () => {
  const PLANS = "Re: Planos de la casa Rivas";
  const plans = (store: MailStore): Row | undefined => store.getState().list.rows.find(({ latest }) => latest.subject === PLANS);

  it("goes to Trash alone, and comes back alone", async () => {
    const { store } = await start(0);
    const before = plans(store)!;
    await store.deleteMessage(before.account, before.latest);
    expect(store.getState().undo).toMatchObject({ verb: { kind: "delete" }, messages: 1 });
    const left = plans(store)!;
    expect(left.messages.map(({ id }) => id)).toEqual(before.messages.slice(0, -1).map(({ id }) => id));
    // The newest of the others stands for it, and the server says the same.
    expect(left.latest.id).toBe(before.messages[1]!.id);
    await store.refresh();
    expect(plans(store)).toEqual(left);
    await store.undo();
    expect(plans(store)).toEqual(before);
    await store.refresh();
    expect(plans(store)).toEqual(before);
  });

  it("can be one's own answer, that is in Sent", async () => {
    const { store } = await start(0);
    const { account, messages } = plans(store)!;
    await store.deleteMessage(account, messages[0]!);
    expect(plans(store)?.messages).toHaveLength(2);
    await store.show({ kind: "mailbox", mailboxId: "trash" });
    expect(store.getState().list.rows.map(({ latest }) => latest.id)).toEqual([messages[0]!.id]);
  });

  it("does not take what arrived after the person looked", async () => {
    const { store } = await start(0);
    const seen = plans(store)!;
    const early = { ...seen, messages: seen.messages.slice(0, 2), latest: seen.messages[1]! };
    await store.act("delete", [early]);
    await store.refresh();
    expect(plans(store)?.messages.map(({ id }) => id)).toEqual([seen.messages[0]!.id, seen.latest.id]);
  });
});

describe("every verb, and back", () => {
  const LABEL = "$label:Obras";
  it.each([
    [{ kind: "move", to: "proveedores" } as const],
    [{ kind: "label", set: { [LABEL]: true } } as const],
    [{ kind: "label", set: { "$label:Facturación": true, "$label:Clientes nuevos": true } } as const],
    [{ kind: "snooze", until: "2100-01-01T11:00:00Z" } as const],
    [{ kind: "mute" } as const],
    [{ kind: "spam" } as const],
    [{ kind: "archive" } as const],
    [{ kind: "delete" } as const],
    [{ kind: "star" } as const],
    [{ kind: "markRead" } as const],
  ])("%j", async (verb) => {
    const { store } = await start(5);
    const before = store.getState();
    const [row, other] = before.list.rows;
    await store.act(verb, [row!, other!]);
    const painted = store.getState().list.rows;
    expect(painted).not.toEqual(before.list.rows);
    await store.refresh();
    // What was painted is what the server has. Only an unread row brings the names of its files.
    const plain = (rows: readonly Row[]): unknown => JSON.parse(JSON.stringify(rows, (key, value: unknown) => (key === "attachments" ? undefined : value)));
    expect(plain(store.getState().list.rows)).toEqual(plain(painted));
    expect(store.getState().failedAction).toBe(0);
    await store.undo();
    expect(store.getState().list.rows).toEqual(before.list.rows);
    await store.refresh();
    expect(store.getState().list.rows).toEqual(before.list.rows);
    expect(store.getState().mail[row!.account]).toEqual(before.mail[row!.account]);
  });

  it("brings back what was snoozed, now or at another hour", async () => {
    const { store } = await start(0);
    const [row] = store.getState().list.rows;
    const first = "2100-01-01T11:00:00Z";
    await store.act({ kind: "snooze", until: first }, [row!]);
    await store.show({ kind: "mailbox", mailboxId: "snoozed" });
    const hours = (): string[] => [...new Set(Object.values(store.getState().mail[row!.account]!.snoozes))];
    const asleep = store.getState().list.rows.find(({ key }) => key === row!.key);
    const others = store.getState().list.rows.length - 1;
    await store.act({ kind: "snooze", until: "2100-02-01T11:00:00Z" }, [asleep!]);
    expect(hours()).toEqual(["2100-02-01T11:00:00Z"]);
    await store.undo();
    expect([hours(), store.getState().list.rows.length]).toEqual([[first], others + 1]);
    await store.act("wake", [asleep!]);
    expect(store.getState()).toMatchObject({ list: { rows: { length: others } }, undo: { reversible: false } });
    await store.show({ kind: "inbox" });
    expect(subjects(store, 1)).toEqual([row!.latest.subject]);
  });

  it("means nothing where there is nothing to do", async () => {
    const { store } = await start(0);
    const [row] = store.getState().list.rows;
    expect([store.can("archive", row!), store.can("notSpam", row!), store.can("mute", row!)]).toEqual([true, false, true]);
    await store.act("mute", [row!]);
    await store.show({ kind: "allMail" });
    const muted = store.getState().list.rows.find(({ threadId }) => threadId === row!.threadId)!;
    expect([store.isMuted(muted), store.can("mute", muted), store.can("archive", muted), store.can("unmute", muted)]).toEqual([true, false, false, true]);
  });
});

describe("while the server has not answered", () => {
  /** Holds the writes until told. */
  const slow = async () => {
    const links = [...demoConnections(NOW, 60)];
    let open: () => void = () => undefined;
    const gate = { hold: false, let: () => { open(); } };
    const original = links[0]!.fetchImpl;
    links[0] = {
      ...links[0]!,
      fetchImpl: async (input, init) => {
        if (gate.hold && typeof init?.body === "string" && init.body.includes("Email/set")) await new Promise<void>((resolve) => { open = resolve; });
        return original(input, init);
      },
    };
    const store = patient();
    await store.start(links);
    return { store, gate };
  };

  it("does not bring back in a refresh, nor in the next page, what is on its way", async () => {
    const { store, gate } = await slow();
    const [row] = store.getState().list.rows;
    const has = (): boolean => store.getState().list.rows.some(({ key }) => key === row!.key);
    const more = store.loadMore();
    gate.hold = true;
    const work = store.act("archive", [row!]);
    await more;
    expect(has()).toBe(false);
    await store.refresh();
    expect(has()).toBe(false);
    gate.let();
    await work;
    expect(has()).toBe(false);
    expect(store.getState().acts).toMatchObject([{ pending: false }]);
  });

  it("undoes after it, and the end is as before", async () => {
    const { store, gate } = await slow();
    const before = store.getState().list.rows;
    gate.hold = true;
    const work = store.act("archive", [before[0]!]);
    const undone = store.undo();
    expect(store.getState().list.rows).toEqual(before);
    gate.hold = false;
    gate.let();
    await Promise.all([work, undone]);
    await store.refresh();
    expect(store.getState().list.rows).toEqual(before);
  });
});

describe("what does not go well", () => {
  /** The first account, with its writes in the hands of the test. */
  const meddled = async (olderCount = 5) => {
    const links = [...demoConnections(NOW, olderCount)];
    const original = links[0]!.fetchImpl;
    /** Called with each request that writes; what it returns is the answer. */
    const hand: { write: ((ask: (instead?: string) => Promise<Response>, body: string) => Promise<Response>) | undefined; offline: boolean } = { write: undefined, offline: false };
    links[0] = {
      ...links[0]!,
      fetchImpl: (input, init) => {
        if (hand.offline) return Promise.reject(new TypeError("offline"));
        const ask = (instead?: string): Promise<Response> => original(input, instead === undefined ? init : { ...init, body: instead });
        const { body } = init ?? {};
        return hand.write !== undefined && typeof body === "string" && /"(Email|Snooze)\/set"/.test(body) ? hand.write(ask, body) : ask();
      },
    };
    const store = patient();
    await store.start(links);
    const { key, ref } = store.account(store.getState().active)!;
    const call = (method: string, args: Record<string, unknown>): Promise<unknown> => store.client(key)!.call([[method, { accountId: ref.accountId, ...args }, "x"]]);
    return { store, hand, call };
  };
  const lose = (): Promise<Response> => Promise.reject(new TypeError("offline"));
  const loseAnswer = async (ask: () => Promise<Response>): Promise<Response> => {
    await ask();
    throw new TypeError("offline");
  };

  it("does not say that it moved something to a folder that is gone", async () => {
    const { store, call } = await meddled();
    const before = store.getState().list.rows;
    await call("Mailbox/set", { destroy: ["proveedores"] });
    await store.act({ kind: "move", to: "proveedores" }, [before[0]!]);
    expect(store.getState()).toMatchObject({ undo: undefined, failure: { kind: "folderGone", undoing: false } });
    expect(store.getState().list.rows).toEqual(before);
  });

  it("nor that it undid what has no folder to go back to", async () => {
    const { store, call } = await meddled();
    const [row] = store.getState().list.rows;
    await store.act({ kind: "move", to: "proveedores" }, [row!]);
    await store.show({ kind: "mailbox", mailboxId: "proveedores" });
    await store.act("delete", store.getState().list.rows);
    await call("Mailbox/set", { destroy: ["proveedores"] });
    await store.undo();
    expect(store.getState()).toMatchObject({ failure: { kind: "folderGone", undoing: true }, list: { rows: [] } });
    await store.show({ kind: "mailbox", mailboxId: "trash" });
    expect(subjects(store, 1)).toEqual([row!.latest.subject]);
  });

  it("is said also when something else was done after it", async () => {
    const { store, hand } = await meddled();
    const [first, second] = store.getState().list.rows;
    hand.write = (ask, body) => (body.includes(first!.latest.id) ? lose() : ask());
    const lost = store.act("archive", [first!]);
    await Promise.all([lost, store.act("archive", [second!])]);
    // Each has its line, and the way back is of the second.
    expect(store.getState()).toMatchObject({ failure: { kind: "unknown" }, undo: { id: 2, messages: 1 } });
    expect(subjects(store, 1)).toEqual([first!.latest.subject]);
    store.dismissFailure(store.getState().failure!.id);
    expect(store.getState()).toMatchObject({ failure: undefined, undo: { id: 2 } });
    await store.undo();
    expect(subjects(store, 2)).toEqual([first!.latest.subject, second!.latest.subject]);
  });

  it("reads again what it acted on, as far down the list as it is", async () => {
    const { store, hand } = await meddled(120);
    while (store.getState().list.more) await store.loadMore();
    const { rows } = store.getState().list;
    const far = rows[100]!;
    hand.write = loseAnswer;
    await store.act("delete", [far]);
    // Nobody answered, and it was done.
    expect(store.getState().failure).toMatchObject({ kind: "unknown", readAgain: true });
    expect(store.getState().list.rows.map(({ key }) => key)).toEqual(rows.filter((row) => row !== far).map(({ key }) => key));
  });

  it("does not know whether it erased, and says so", async () => {
    const { store, hand } = await meddled();
    await store.act("delete", store.getState().list.rows.slice(0, 2));
    await store.show({ kind: "mailbox", mailboxId: "trash" });
    const [erased, other] = store.getState().list.rows;
    let asked = 0;
    hand.write = (ask) => {
      asked += 1;
      return loseAnswer(ask);
    };
    await store.act("delete", [erased!]);
    expect(asked).toBe(1);
    expect(store.getState()).toMatchObject({ undo: undefined, failure: { kind: "unknown", readAgain: true }, list: { rows: [other] } });
  });

  it("says that the list may be old when there is no connection to read it", async () => {
    const { store, hand } = await meddled();
    const before = store.getState().list.rows;
    hand.offline = true;
    await store.act("archive", [before[0]!]);
    expect(store.getState().failure).toMatchObject({ kind: "unknown", readAgain: false });
    expect(store.getState().list.rows).toEqual(before);
  });

  it("puts back only what was refused, and undoes the rest", async () => {
    const { store, hand } = await meddled();
    const before = store.getState().list.rows;
    const [first, second] = before;
    const { id } = second!.latest;
    // The server does everything but one, and says why.
    hand.write = async (ask, body) => {
      hand.write = undefined;
      const request = JSON.parse(body) as { methodCalls: [string, { update: Record<string, unknown> }, string][] };
      const args = request.methodCalls[0]![1];
      args.update = Object.fromEntries(Object.entries(args.update).filter(([one]) => one !== id));
      const said = (await (await ask(JSON.stringify(request))).json()) as { methodResponses: [string, Record<string, unknown>, string][] };
      said.methodResponses[0]![1].notUpdated = { [id]: { type: "forbidden" } };
      return new Response(JSON.stringify(said));
    };
    await store.act("archive", [first!, second!]);
    expect(store.getState()).toMatchObject({ failure: { kind: "partly", done: 2, refused: 1 }, undo: { conversations: 1, messages: 2, reversible: true } });
    expect(subjects(store, 1)).toEqual([second!.latest.subject]);
    await store.undo();
    await store.refresh();
    expect(store.getState().list.rows).toEqual(before);
  });

  it("counts what was done, and not what another device had taken", async () => {
    const { store, call } = await meddled();
    const [first, second] = store.getState().list.rows;
    await call("Email/set", { update: { [first!.latest.id]: { "mailboxIds/inbox": null, "mailboxIds/junk": true } } });
    await store.act("delete", [first!, second!]);
    // Of the three that were asked for, one was in Spam already.
    expect(store.getState()).toMatchObject({ failure: undefined, undo: { conversations: 2, messages: 2 } });
    await call("Email/set", { update: { [second!.latest.id]: { "mailboxIds/trash": null, "mailboxIds/junk": true } } });
    // And when nothing was left to do, there is nothing to say.
    await store.act("delete", [second!]);
    expect(store.getState()).toMatchObject({ failure: undefined, undo: undefined });
  });
});

describe("the offer to undo", () => {
  it("does not outlive the connection it was made with", async () => {
    const links = [...demoConnections(NOW, 5)];
    const store = patient();
    await store.start(links);
    const [row] = store.getState().list.rows;
    await store.act("archive", [row!]);
    const { signInId } = row === undefined ? { signInId: "" } : store.account(row.account)!.ref;
    store.setTrouble(signInId, { kind: "unreachable", error: "network" });
    await store.reopen(signInId);
    // Another action has the number of that one now.
    expect(store.getState().undo).toBeUndefined();
    const [, unread] = store.getState().list.rows;
    await store.markRead(unread!.account, unread!.messages);
    await store.undo();
    await store.refresh();
    expect(store.getState().list.rows.find(({ key }) => key === unread!.key)!.latest.keywords?.$seen).toBe(true);
    expect(subjects(store, 1)).not.toEqual([row!.latest.subject]);
  });

  it("holds while the person reads other mail", async () => {
    const { store } = await start(20);
    const [row, ...others] = store.getState().list.rows;
    await store.act("archive", [row!]);
    for (const other of others.slice(0, 8)) await store.markRead(other.account, other.messages);
    await store.undo();
    await store.refresh();
    expect(store.getState().failure).toBeUndefined();
    expect(subjects(store, 1)).toEqual([row!.latest.subject]);
  });

  it("gives back the first thing that was ever snoozed as it was, and not as new mail", async () => {
    const links = [...demoConnections(NOW, 5)];
    // The server makes the folder when it is needed, and the phone has not heard of it.
    const original = links[0]!.fetchImpl;
    let hidden = true;
    links[0] = {
      ...links[0]!,
      fetchImpl: async (input, init) => {
        const answer = await original(input, init);
        const { body } = init ?? {};
        if (typeof body !== "string" || !body.includes("Mailbox/get") || !hidden) return answer;
        const said = (await answer.json()) as { methodResponses: [string, { list?: { id: string }[] }, string][] };
        for (const [name, args] of said.methodResponses) if (name === "Mailbox/get") args.list = args.list?.filter(({ id }) => id !== "snoozed") ?? [];
        return new Response(JSON.stringify(said));
      },
    };
    const store = patient();
    await store.start(links);
    const before = store.getState().list.rows;
    const work = store.act({ kind: "snooze", until: "2100-01-01T11:00:00Z" }, [before[0]!]);
    hidden = false;
    await Promise.all([work, store.undo()]);
    await store.refresh();
    expect(store.getState().failure).toBeUndefined();
    expect(store.getState().list.rows).toEqual(before);
  });
});

describe("marking", () => {
  it("reads, stars and undoes both on the whole conversation", async () => {
    const { store } = await start();
    const row = (): Row => store.getState().list.rows[0]!;
    await store.act("markRead", [row()]);
    expect([isRowUnread(row()), unread(store)]).toEqual([false, 2]);
    await store.act("star", [row()]);
    expect(isRowStarred(row())).toBe(true);
    await store.act("unstar", [row()]);
    await store.refresh();
    expect([isRowStarred(row()), isRowUnread(row())]).toEqual([false, false]);
  });

  it("acts on the selection and lets go of it", async () => {
    const { store } = await start();
    const [a, b] = store.getState().list.rows;
    store.toggleSelected(a!.key);
    store.toggleSelected(b!.key);
    store.toggleSelected(a!.key);
    expect(store.selectedRows()).toEqual([b]);
    await store.act("markRead", store.selectedRows());
    expect(store.getState().selection.size).toBe(0);
  });
});

describe("other views", () => {
  it.each([
    [{ kind: "starred" } as const, ["Re: Fotos de la obra", "Ideas para la muestra"]],
    [{ kind: "label", keyword: "$label:Obras" } as const, ["Contrato firmado"]],
    [{ kind: "mailbox", mailboxId: "proveedores" } as const, []],
  ])("%j", async (view, expected) => {
    const { store } = await start(0);
    await store.show(view);
    expect(subjects(store, 9)).toEqual(expected);
  });

  it("leaves spam and trash out of all mail", async () => {
    const { store } = await start(0);
    await store.show({ kind: "allMail" });
    expect(subjects(store, 99)).not.toContain("Usted ha sido elegido");
    expect(subjects(store, 99)).toContain("Visita a la obra");
  });

  it("drops an answer that arrives after moving on", async () => {
    const { store } = await start(0);
    const slow = store.show({ kind: "starred" });
    await store.show({ kind: "mailbox", mailboxId: "proveedores" });
    await slow;
    expect(store.getState().list.rows).toEqual([]);
  });

  it("changes account with its own inbox", async () => {
    const { store } = await start(0);
    await store.switchAccount(store.getState().accounts[1]!.key);
    expect(subjects(store, 1)).toEqual(["Pedido de semillas: falta tu visto"]);
  });
});

describe("with mail kept on the phone", () => {
  it("each account gets its place when it opens, hears the news before it is read, and ends with it", async () => {
    const calls: string[] = [];
    const links = demoConnections(NOW, 0);
    const store = new TestStore(undefined, {
      status: () => undefined, recall: () => Promise.resolve(undefined),
      remember: () => undefined,
      waiting: () => undefined,
      trouble: () => undefined,
      keepAgain: () => Promise.resolve(),
      saw: () => Promise.resolve(),
      settleHeld: () => Promise.resolve(),
      close: (signInId) => void calls.push(`close ${signInId ?? "all"}`),
      reading: () => undefined,
      setScrolling: () => undefined,
      keep: ({ source, account }) => {
        calls.push(`keep ${account.ref.signInId}`);
        const page = source.page.bind(source);
        return Object.assign(source, {
          heed: () => Promise.resolve(calls.push("heed")),
          page: (...asked: Parameters<typeof page>) => {
            calls.push("page");
            return page(...asked);
          },
        });
      },
    });
    await store.start(links);
    const [first, second] = links.map(({ signIn }) => signIn.id);
    const { active } = store.getState();
    expect(calls).toEqual(["close all", `keep ${first}`, `keep ${second}`, "page"]);
    calls.length = 0;
    await store.hear(active!);
    expect(calls).toEqual(["heed", "page"]);
    calls.length = 0;
    await store.refresh();
    expect(calls).toEqual(["heed", "page"]);
    calls.length = 0;
    // It heard already. Asking again would go on for ever.
    await store.reread(active!);
    expect(calls).toEqual(["page"]);
    calls.length = 0;
    store.drop(first!);
    expect(calls[0]).toBe(`close ${first}`);
    store.close();
    expect(calls.at(-1)).toBe("close all");
  });
});

describe("a search", () => {
  const search = async (store: MailStore, text: string): Promise<(string | null | undefined)[]> => {
    await store.search(store.searchFor(text));
    return subjects(store, 9);
  };
  /** Each request and its answer, to keep them waiting. */
  function gate(links: Connection[], hold: (body: string) => boolean): { bodies: string[]; urls: string[]; open: () => void } {
    const waiting: (() => void)[] = [];
    const seen = { bodies: [] as string[], urls: [] as string[], open: () => { waiting.splice(0).forEach((go) => { go(); }); } };
    const original = links[0]!.fetchImpl;
    links[0] = {
      ...links[0]!,
      fetchImpl: async (input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        seen.bodies.push(body);
        seen.urls.push(input as string);
        if (hold(body)) await new Promise<void>((go) => { waiting.push(go); });
        return original(input, init);
      },
    };
    return seen;
  }

  it("goes over the account by words and operators, without Spam nor Trash", async () => {
    const { store } = await start(0);
    expect(await search(store, "ladrillo")).toEqual(["Materiales para la fachada"]);
    expect(await search(store, "label:Obras")).toEqual(["Contrato firmado"]);
    expect(await search(store, "elegido")).toEqual([]);
    expect(await search(store, "elegido in:anywhere")).toEqual(["Usted ha sido elegido"]);
    expect(await search(store, "in:spam")).toEqual(["Usted ha sido elegido"]);
    expect(await search(store, "in:nada elegido")).toEqual([]);
  });

  it("marks what it found, after showing it", async () => {
    const { store } = await start(0);
    await store.search(store.searchFor("ladrillo"));
    await Promise.resolve();
    await new Promise((go) => { setTimeout(go, 0); });
    expect(Object.values(store.getState().marks)[0]?.preview).toContain("<mark>");
  });

  it("puts the list back as it was, without waiting, with what was done meanwhile", async () => {
    const { store } = await start();
    await store.loadMore();
    const before = store.getState();
    await store.search(store.searchFor("casa"));
    expect(store.getState().behind).toBe(before);
    const plans = store.getState().list.rows.find(({ latest }) => latest.subject?.includes("Planos"))!;
    await store.act("archive", [plans]);
    const leaving = store.leaveSearch();
    const after = store.getState();
    expect(after).toMatchObject({ view: before.view, behind: undefined, marks: {} });
    expect(after.list.rows).toEqual(before.list.rows.filter(({ key }) => key !== plans.key));
    expect(after.list.rows.at(-1)).toBe(before.list.rows.at(-1));
    await leaving;
    expect(store.getState().list.rows).toHaveLength(after.list.rows.length);
  });

  it("puts back a row whose action is taken back during the search", async () => {
    const { store } = await start();
    const [first] = store.getState().list.rows;
    await store.act("archive", [first!]);
    await store.search(store.searchFor("casa"));
    await store.undo();
    await store.leaveSearch();
    expect(store.getState().list.rows[0]?.key).toBe(first?.key);
  });

  it("does not lose the list when it was not there yet", async () => {
    const { store } = await start(0);
    const slow = store.show({ kind: "starred" });
    await store.search(store.searchFor("casa"));
    await slow;
    await store.leaveSearch();
    expect(subjects(store, 9)).toEqual(["Re: Fotos de la obra", "Ideas para la muestra"]);
  });

  it("never shows the results of an older one", async () => {
    const links = [...demoConnections(NOW, 0)];
    const seen = gate(links, (body) => body.includes("ladrillo"));
    const store = new TestStore();
    await store.start(links);
    const slow = store.search(store.searchFor("ladrillo"));
    await store.search(store.searchFor("contrato"));
    expect(subjects(store, 1)).toEqual(["Contrato firmado"]);
    seen.open();
    await slow;
    expect(subjects(store, 1)).toEqual(["Contrato firmado"]);
    // A search is private, and an address is written down on the way.
    expect(seen.urls.join(" ")).not.toMatch(/ladrillo|contrato/i);
  });

  it("keeps a result that was unread until it was opened", async () => {
    const { store } = await start(0);
    await store.search(store.searchFor("is:unread in:inbox"));
    const [row, ...others] = store.getState().list.rows;
    await store.markRead(row!.account, row!.messages);
    await store.hear(row!.account);
    expect(store.getState().list.rows.map(({ key }) => key)).toEqual([row, ...others].map((one) => one!.key));
    await store.act("archive", [store.getState().list.rows[0]!]);
    await store.hear(row!.account);
    expect(store.getState().list.rows.map(({ key }) => key)).toEqual(others.map(({ key }) => key));
  });

  it("looks in every account from All inboxes", async () => {
    const { store } = await start(0);
    await store.search(store.searchFor("de"));
    expect(new Set(store.getState().list.rows.map(({ account }) => account)).size).toBe(1);
    await store.leaveSearch();
    await store.show({ kind: "allInboxes" });
    await store.search(store.searchFor("de"));
    expect(new Set(store.getState().list.rows.map(({ account }) => account)).size).toBe(2);
  });

  it("finds what is muted, that no server looks for", async () => {
    const { store } = await start(0);
    const plans = store.getState().list.rows[0]!;
    await store.act("mute", [plans]);
    await store.search(store.searchFor("casa is:muted"));
    expect(store.getState().list.rows.map(({ key }) => key)).toEqual([plans.key]);
  });

  it("goes on by page, whatever the list under it was doing", async () => {
    const { store } = await start(60);
    const behind = store.loadMore();
    await store.search(store.searchFor("de"));
    expect(store.getState().list.more).toBe(true);
    const first = store.getState().list.rows.length;
    await store.loadMore();
    expect(store.getState().list.rows.length).toBeGreaterThan(first);
    await behind;
    await store.leaveSearch();
    await store.loadMore();
    expect(store.getState().list.rows.length).toBeGreaterThan(PAGE_SIZE);
  });

  it("goes away with the account it was of", async () => {
    const { store } = await start(0);
    await store.search(store.searchFor("casa"));
    store.drop(store.getState().accounts[0]!.ref.signInId);
    expect(store.getState()).toMatchObject({ view: { kind: "inbox" }, behind: undefined, marks: {} });
    expect(JSON.stringify(store.getState())).not.toContain("Rivas");
  });
});
