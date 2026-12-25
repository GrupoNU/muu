/**
 * @jest-environment node
 *
 * The app's sign-in and mail against a real Muu, over real TLS and a real mail
 * server. What it needs, and when it is skipped: src/test/live.ts.
 */
import { destroyMessages, refetchEmails } from "@muu/core/mail/write";

import { LiveMail } from "../live/liveMail";
import { MailStore } from "../state/mailStore";
import { LivePhone, person, until, users, wire } from "../test/live";
import { SignIns } from "./signIns";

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

  it("deletes as many times as it is asked, and the message stays in Trash", async () => {
    await store.show({ kind: "inbox" }, true);
    const row = store.getState().list.rows.find(({ messages }) => messages.length === 1)!;
    const { ref } = store.account(row.account)!;
    const client = store.client(row.account)!;
    const trash = store.mailboxes(row.account).find((mailbox) => mailbox.role === "trash")?.id ?? "";
    const where = async (): Promise<string[] | undefined> => {
      const [email] = await refetchEmails(client, ref.accountId, [row.latest.id], ["id", "mailboxIds"]);
      return email === undefined ? undefined : Object.keys(email.mailboxIds ?? {});
    };
    // The same row each time, as after an answer that did not come.
    for (let times = 0; times < 3; times += 1) {
      await store.act("delete", [row]);
      expect(await where()).toEqual([trash]);
    }
    await store.undo();
    expect(await where()).not.toEqual([trash]);
    expect(store.getState().failedAction).toBe(0);
    // What it was before: the second one erased it.
    await destroyMessages(client, ref.accountId, [row.latest.id]);
    expect(await where()).toEqual([trash]);
    await destroyMessages(client, ref.accountId, [row.latest.id]);
    expect(await where()).toBeUndefined();
    await store.show({ kind: "inbox" }, true);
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
