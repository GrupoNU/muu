import { destroyMessages } from "@muu/core/mail/write";

import { demoConnections } from "../demo/connections";
import type { AccountKey } from "./accounts";
import { mergePages, MailStore, PAGE_SIZE, type Connection } from "./mailStore";
import { isRowStarred, isRowUnread, makeRow, type Row } from "./rows";

const NOW = Date.now();

async function start(olderCount = 60): Promise<{ store: MailStore; links: Connection[] }> {
  const links = [...demoConnections(NOW, olderCount)];
  const store = new MailStore();
  await store.start(links);
  return { store, links };
}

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
    const store = new MailStore();
    await store.start(
      demoConnections(NOW, 0).map((link) => ({
        ...link,
        fetchImpl: () => Promise.reject(new TypeError("offline")),
      })),
    );
    expect(store.getState()).toMatchObject({ ready: false, startError: "network" });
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
    const store = new MailStore();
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
    expect(store.getState().undo).toMatchObject({ kind: "archive", count: 1 });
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
    const store = new MailStore();
    await store.start(links);
    broken.active = true;
    await store.act("archive", [store.getState().list.rows[0]!]);
    expect(subjects(store, 1)).toEqual(["Re: Planos de la casa Rivas"]);
    expect(store.getState()).toMatchObject({ failedAction: 1, undo: undefined });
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
      const store = new MailStore();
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

    it("leaves it in Trash, however many times it takes", async () => {
      const { store, losing } = await deaf();
      const row = store.getState().list.rows[0]!;
      losing.active = true;
      // The row came back, so the person does it again.
      for (let times = 1; times <= 3; times += 1) {
        await store.act("delete", [store.getState().list.rows[0]!]);
        expect(store.getState().failedAction).toBe(times);
        expect(subjects(store, 1)).toEqual([row.latest.subject]);
      }
      losing.active = false;
      await store.act("delete", [row]);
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
    expect(store.getState().undo).toBeUndefined();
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
    [{ kind: "search", text: "ladrillo" } as const, ["Materiales para la fachada"]],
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
