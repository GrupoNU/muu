import type { Email } from "@muu/core/mail/types";

import { download } from "../reader/files";
import { MemoryFiles } from "../test/files";
import { KeptPhone, SERVER } from "../test/keptPhone";
import { MailServer, type Message } from "../test/mailServer";
import { fetchOf } from "../test/muuFetch";
import { accountKey, type AccountKey } from "./accounts";
import { MailStore, type Connection } from "./mailStore";
import { INBOX } from "./view";

/** The store of the screens over the mail that is really kept: the keeper, the rounds, the bodies and the files of the app. */
const START = Date.parse("2026-12-30T12:00:00Z");
const NOW = START / 1000;
const DAY = 86_400;
const keyOf = (id: string): AccountKey => accountKey({ server: SERVER, signInId: id, accountId: "a1" });

const ends: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

interface Bench {
  readonly phone: KeptPhone;
  readonly store: MailStore;
  readonly servers: Record<string, MailServer>;
  readonly inbox: Record<string, string>;
  /** A server with some mail, and how to sign in there. */
  readonly link: (id: string) => Connection;
}

async function start(...signIns: string[]): Promise<Bench> {
  const phone = await new KeptPhone(signIns, () => START, { onHeard: (key) => void store.reread(key) }).start();
  const store: MailStore = new MailStore(() => Promise.resolve(), phone.mails);
  const [servers, inbox]: [Bench["servers"], Bench["inbox"]] = [{}, {}];
  const link = (id: string): Connection => {
    const server = new MailServer();
    server.now = () => START;
    const folder = server.folder("Inbox", "inbox");
    server.folder("Archive", "archive");
    server.folder("Spam", "junk");
    for (let n = 1; n <= 3; n += 1) server.add(folder, NOW - n * DAY, { blob: `${id}${n}` });
    [servers[id], inbox[id]] = [server, folder];
    return { signIn: { id, server: SERVER, status: "active" }, fetchImpl: fetchOf(server, `${id}@example.com`, () => "nine byte") };
  };
  ends.push(async () => {
    store.close();
    await phone.end();
  });
  await store.start(signIns.map(link));
  for (const id of signIns) await phone.still(keyOf(id));
  return { phone, store, servers, inbox, link };
}
const shown = (store: MailStore): readonly string[] => store.getState().list.rows.map(({ latest }) => latest.blobId ?? "");
const textOf = (email: Email | undefined): string | undefined => email?.bodyValues?.["1"]?.value;
const first = (server: MailServer): Message => server.live().find(({ blob }) => blob.endsWith("1"))!;

it("the list and the reader are of the phone once it has them, and go on without a server", async () => {
  const { store, servers, phone } = await start("ana");
  const server = servers.ana!;
  await store.refresh();
  await phone.still(keyOf("ana"));
  server.fault = () => "before";
  await store.show({ kind: "allMail" });
  await store.show(INBOX);
  expect(shown(store)).toEqual(["ana1", "ana2", "ana3"]);
  // The one that brings a file says its name, unread, as the server's list does.
  expect(store.getState().list.rows[2]?.latest.attachments?.[0]?.name).toBe("plan.pdf");
  const reading = store.reading(keyOf("ana"))!;
  const message = first(server);
  const conversation = await reading.conversation(message.id);
  expect(conversation?.map(({ id }) => id)).toEqual([message.id]);
  expect(textOf((await reading.read(conversation!)).texts.get(message.id))).toBe("<p>ana1 by 1</p>");
});

it("what is archived from the list leaves it, its text stays, and what is taken for Spam leaves the phone", async () => {
  const { store, servers, phone, inbox } = await start("ana");
  const server = servers.ana!;
  const key = keyOf("ana");
  const [row] = store.getState().list.rows;
  await store.act({ kind: "archive" }, [row!]);
  await phone.still(key);
  expect(server.live().filter(({ folder }) => folder === inbox.ana).map(({ blob }) => blob)).toEqual(["ana2", "ana3"]);
  expect(shown(store)).toEqual(["ana2", "ana3"]);
  const reading = store.reading(key)!;
  server.fault = () => "before";
  expect((await reading.read(row!.messages)).texts.size).toBe(1);
  server.fault = () => undefined;
  const spam = server.data.folders.find(({ role }) => role === "junk")!.id;
  server.change((touch) => {
    const message = first(server);
    message.folder = spam;
    touch(message);
  });
  await store.hear(key);
  await phone.still(key);
  server.fault = () => "before";
  expect(await reading.read(row!.messages)).toMatchObject({ texts: new Map(), error: "network" });
});

it("each account reads its own: the same ids, and the same bytes, in two of them", async () => {
  const { store, servers, phone } = await start("ana", "eva");
  for (const id of ["ana", "eva"]) servers[id]!.fault = () => "before";
  const one = first(servers.ana!);
  const [ana, eva] = ["ana", "eva"].map((id) => store.reading(keyOf(id))!);
  const asked = [{ id: one.id, blobId: one.blob } as Email];
  expect((await ana!.read(asked)).texts.size).toBe(1);
  expect((await eva!.read(asked)).texts.size).toBe(0);
  // One leaves, and the other goes on.
  store.drop("ana");
  expect([store.reading(keyOf("ana")), phone.mails.status(keyOf("ana"))]).toEqual([undefined, undefined]);
  expect((await ana!.read(asked)).texts.size).toBe(0);
  expect((await eva!.conversation(first(servers.eva!).id))?.length).toBe(1);
});

it("a file that was opened opens later without a server, until its session ends", async () => {
  const { store, servers, phone } = await start("ana");
  const server = servers.ana!;
  const key = keyOf("ana");
  const message = server.live().find(({ blob }) => blob === "ana3")!;
  const reading = store.reading(key)!;
  const { texts } = await reading.read((await reading.conversation(message.id))!);
  const [part] = texts.get(message.id)?.attachments ?? [];
  const source = { client: store.client(key), files: new MemoryFiles(), signInId: "ana", accountId: "a1", kept: reading.files, message: message.blob };
  await download(part!, source);
  server.fault = () => "before";
  const files = new MemoryFiles();
  expect(files.text(await download(part!, { ...source, client: undefined, files }))).toBe("nine byte");
  store.setTrouble("ana", { kind: "ended", reason: "revoked", erased: false });
  expect(store.reading(key)?.files).toBeUndefined();
  await phone.keeper.ended("ana");
  await expect(download(part!, { ...source, client: undefined, files: new MemoryFiles() })).rejects.toMatchObject({ kind: "network" });
});

it("a file goes with its message, as soon as the phone hears that it went", async () => {
  const { store, servers, phone } = await start("ana");
  const server = servers.ana!;
  const key = keyOf("ana");
  const message = server.live().find(({ blob }) => blob === "ana3")!;
  const reading = store.reading(key)!;
  const [part] = (await reading.read((await reading.conversation(message.id))!)).texts.get(message.id)?.attachments ?? [];
  await download(part!, { client: store.client(key), files: new MemoryFiles(), signInId: "ana", accountId: "a1", kept: reading.files, message: message.blob });
  const [{ folder } = { folder: "" }] = [...phone.stores.held.values()].flatMap(({ accounts }) => accounts);
  expect(await phone.sealed.sealedNames(folder)).toHaveLength(1);
  server.change((touch) => {
    message.isDead = true;
    touch(message);
  });
  await store.hear(key);
  await phone.still(key);
  expect(await phone.sealed.sealedNames(folder)).toEqual([]);
});

it("nothing is brought while somebody moves the list, also of an account that opens meanwhile", async () => {
  const { store, servers, phone, inbox, link } = await start("ana");
  const server = servers.ana!;
  const key = keyOf("ana");
  store.setScrolling(true);
  await phone.enter("eva");
  await store.add(link("eva"));
  await phone.still(keyOf("eva"));
  expect([phone.mails.status(keyOf("eva"))?.phase, servers.eva!.reads]).toEqual(["equal", 0]);
  await store.switchAccount(key);
  server.change(() => server.add(inbox.ana!, NOW, { blob: "new" }));
  await store.hear(key);
  await phone.still(key);
  const { reads } = server;
  store.setScrolling(false);
  await phone.still(key);
  await phone.still(keyOf("eva"));
  expect([server.reads - reads, servers.eva!.reads]).toEqual([1, 1]);
  expect(shown(store)[0]).toBe("new");
});
