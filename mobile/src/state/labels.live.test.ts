/**
 * @jest-environment node
 *
 * A label whose name has capital letters, on a real Muu and a real mail server: they
 * say its keyword in lower case. What it needs, and when it is skipped: src/test/live.ts.
 */
import { labelStateFor } from "@muu/core/mail/labels";
import { labelsFor } from "@muu/core/mail/labelStore";
import { savePrefs } from "@muu/core/mail/prefs";

import { SignIns } from "../accounts/signIns";
import { LivePhone, person, users } from "../test/live";
import type { Account } from "./accounts";
import { MailStore } from "./mailStore";
import type { Row } from "./rows";

const NAME = `Obra${Date.now().toString(36).toUpperCase()}`;
const KEYWORD = `$label:${NAME}`;

(users.length < 1 ? describe.skip : describe)("a label with capital letters on a real server", () => {
  jest.setTimeout(120_000);
  const phone = new LivePhone();
  const signIns = new SignIns(phone);
  const store = new MailStore();
  let ana: Account;
  const find = async (): Promise<Row> => {
    for (let tries = 0; tries < 60; tries += 1) {
      await store.show({ kind: "inbox" }, true);
      const row = store.getState().list.rows.find(({ latest }) => latest.subject === `Con ${NAME}`);
      if (row !== undefined) return row;
      await new Promise((go) => { setTimeout(go, 250); });
    }
    throw new Error("it did not arrive");
  };

  beforeAll(async () => {
    await signIns.load();
    const { address, password } = users[0]!;
    const found = await signIns.discover(address, new AbortController().signal);
    if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
    phone.person = (url) => person(url, address, password);
    expect(await signIns.signIn(found.server, address)).toMatchObject({ kind: "done" });
    await store.start(signIns.getState().signIns.map((item) => signIns.connection(item, { blocked: jest.fn(), clock: jest.fn() })));
    [ana] = store.getState().accounts as [Account];
    const client = store.client(ana.key)!;
    await savePrefs(client, ana.ref.accountId, { labels: { [KEYWORD]: { color: "amber", visibility: "show" } } });
    const inbox = store.mailboxes(ana.key).find(({ role }) => role === "inbox")!.id;
    await client.call([["Email/set", { accountId: ana.ref.accountId, create: { m: {
      mailboxIds: { [inbox]: true },
      from: [{ name: null, email: ana.address }],
      subject: `Con ${NAME}`,
      textBody: [{ partId: "t", type: "text/plain" }],
      bodyValues: { t: { value: "Hola" } },
    } } }, "c"]]);
    await find();
    await store.refresh();
  });
  afterAll(async () => {
    await savePrefs(store.client(ana.key)!, ana.ref.accountId, { labels: {} });
    store.close();
  });

  it("keeps its name and its colour on the message, in its view and in the menus", async () => {
    await store.act({ kind: "label", set: { [KEYWORD]: true } }, [await find()]);
    const row = await find();
    // This is what the stand-ins did not do.
    expect(row.latest.keywords).toHaveProperty([KEYWORD.toLowerCase()], true);
    const labels = store.getState().mail[ana.key]!.labels;
    expect(labelsFor(row.latest.keywords, labels)).toEqual([{ keyword: KEYWORD, name: NAME, colorId: "amber", visibility: "show" }]);
    expect(labelStateFor(KEYWORD, [row.latest.keywords])).toBe("all");
    await store.show({ kind: "label", keyword: KEYWORD });
    expect(store.getState().list.rows.map(({ latest }) => latest.id)).toEqual([row.latest.id]);
  });

  it("is taken off, and put back", async () => {
    await store.show({ kind: "label", keyword: KEYWORD }, true);
    const [row] = store.getState().list.rows;
    await store.act({ kind: "label", set: { [KEYWORD]: false } }, [row!]);
    expect(store.getState().list.rows).toEqual([]);
    expect((await find()).latest.keywords).not.toHaveProperty([KEYWORD.toLowerCase()]);
    await store.undo();
    expect((await find()).latest.keywords).toHaveProperty([KEYWORD.toLowerCase()], true);
  });
});
