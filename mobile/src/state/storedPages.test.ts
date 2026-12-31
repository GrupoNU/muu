import { ApiError } from "@muu/core/api/errors";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openCopy } from "../store/copy";
import { openDatabase, StoreError, type Connection } from "../store/db";
import type { MailRows } from "../store/mail";
import { MailSync } from "../store/sync";
import { nodeDriver } from "../test/database";
import { emailOf, MailServer, type Message } from "../test/mailServer";
import type { AccountKey } from "./accounts";
import { mergePages } from "./mailStore";
import { makeRow, type Row } from "./rows";
import { StoredPages, type Page, type Pages } from "./storedPages";
import { INBOX, type View } from "./view";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const DAY = 86_400;
const OFFLINE = new ApiError("network", "offline");

const open: Connection[] = [];
const syncs: MailSync[] = [];
afterEach(async () => {
  for (const sync of syncs.splice(0)) sync.close();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (const one of open.splice(0)) await one.close();
});

/** An account with its server, that can stop answering, and its copy. */
class Bench {
  readonly key: AccountKey;
  readonly server = new MailServer();
  readonly inbox: string;
  readonly archive: string;
  refuses: ApiError | undefined;
  /** Pages asked for to the server, by where they begin. */
  readonly asked: number[] = [];
  readonly sync: MailSync;
  readonly pages: StoredPages;
  private readonly folder = mkdtempSync(join(tmpdir(), "muu-pages-"));
  private made: Promise<MailRows> | undefined;

  constructor(name: string) {
    this.key = name as AccountKey;
    this.server.now = () => NOW;
    this.inbox = this.server.folder("Inbox", "inbox");
    this.archive = this.server.folder("Archive", "archive");
    this.server.fault = () => (this.refuses === undefined ? undefined : "before");
    const copy = (): Promise<MailRows> => (this.made ??= this.openCopy());
    this.sync = new MailSync({ accountId: "a1", server: this.server, copy, now: () => NOW, timer: () => undefined });
    syncs.push(this.sync);
    this.pages = new StoredPages({ account: this.key, mailboxes: () => this.server.mailboxes(), copy, covered: (walk) => this.sync.covered(walk), network: this.network });
  }

  private async openCopy(): Promise<MailRows> {
    const connect = async (): Promise<Connection> => {
      const one = await openDatabase(nodeDriver(), { folder: this.folder, key: "ab".repeat(32), kind: "mail" });
      open.push(one);
      return one;
    };
    return openCopy({ openMail: async () => ({ account: {} as never, writer: await connect(), reader: await connect() }), eraseMail: () => Promise.resolve(), refillMail: () => Promise.resolve() }, "s", "a");
  }

  readonly network: Pages = {
    page: (view, after, count) => {
      if (this.refuses !== undefined) return Promise.reject(this.refuses);
      const position = after?.position ?? 0;
      this.asked.push(position);
      const folder = view.kind === "mailbox" ? view.mailboxId : this.server.data.folders.find(({ role }) => role === "inbox")?.id;
      const latest = new Map<string, Message>();
      for (const message of this.server.live().filter((one) => one.folder === folder).sort((a, b) => a.second - b.second || a.n - b.n)) latest.set(message.thread, message);
      const all = [...latest.values()].sort((a, b) => b.second - a.second || b.n - a.n);
      const rows = all.slice(position, position + count).map((message) => makeRow(this.key, emailOf(message), []));
      return Promise.resolve({ rows, position: position + rows.length, more: position + rows.length < all.length });
    },
  };

  /** The rounds have done all there was to do. */
  async equal(): Promise<void> {
    this.sync.setFront(true);
    await this.sync.hear();
    while (this.sync.status.phase !== "equal") await new Promise((resolve) => setImmediate(resolve));
  }

  page(count = 3, after?: Page, view: View = INBOX): Promise<Page> {
    const last = after?.rows.at(-1);
    return this.pages.page(view, after === undefined || last === undefined ? undefined : { row: last, position: after.position }, count);
  }

  /** As the list asks for them: whatever comes twice is passed over. */
  async all(view: View): Promise<readonly string[]> {
    const rows = new Map<string, Row>();
    let page = await this.page(7, undefined, view);
    for (let turns = 0; ; turns += 1) {
      for (const row of page.rows) rows.set(row.key, row);
      if (!page.more) return [...rows.values()].map(({ latest }) => latest.id);
      if (turns > 99) throw new Error("It does not end");
      page = await this.page(7, page, view);
    }
  }
}

const ids = ({ rows }: Pick<Page, "rows">): readonly string[] => rows.map(({ latest }) => latest.id);

it("when all that the server gave so far was hidden, it goes on from its place there, and from the top here", async () => {
  const bench = new Bench("a");
  const made = [1, 2].map((n) => bench.server.add(bench.inbox, NOW / 1000 + n).id).reverse();
  expect(ids(await bench.pages.page(INBOX, { row: undefined, position: 1 }, 9))).toEqual(made.slice(1));
  expect(bench.asked).toEqual([1]);
  await bench.equal();
  expect(ids(await bench.pages.page(INBOX, { row: undefined, position: 1 }, 9))).toEqual(made);
  expect(bench.asked).toEqual([1]);
});

it("comes from the phone, page after page, and the server is not asked", async () => {
  const bench = new Bench("a");
  const made = [1, 2, 3, 4, 5].map((n) => bench.server.add(bench.inbox, NOW / 1000 + n).id).reverse();
  await bench.equal();
  const first = await bench.page();
  expect([ids(first), first.more]).toEqual([made.slice(0, 3), true]);
  const second = await bench.page(3, first);
  expect([ids(second), second.more, second.position]).toEqual([made.slice(3), false, 5]);
  bench.refuses = OFFLINE;
  await bench.sync.hear();
  expect(ids(await bench.page())).toEqual(made.slice(0, 3));
  expect(bench.asked).toEqual([]);
});

it("goes on with the server past what is kept, and leaves nothing out", async () => {
  const bench = new Bench("a");
  const seconds = [...Array.from({ length: 20 }, (_none, n) => n * DAY), ...Array.from({ length: 20 }, (_none, n) => (91 + n) * DAY)];
  const made = seconds.map((ago) => bench.server.add(bench.archive, NOW / 1000 - ago));
  // One that is there because of its conversation is not a sign that the ones above it are.
  bench.server.add(bench.inbox, NOW / 1000, { thread: made[30]!.thread });
  await bench.equal();
  const view: View = { kind: "mailbox", mailboxId: bench.archive };
  expect(await bench.all(view)).toEqual(made.map(({ id }) => id));
  expect(bench.asked.length).toBeGreaterThan(0);
  // Some of the ones above left, and no round heard of it yet.
  for (const message of made.slice(0, 5)) message.isDead = true;
  expect(await bench.all(view)).toEqual(made.map(({ id }) => id));
  // Without the server, what there is.
  bench.refuses = OFFLINE;
  expect(await bench.all(view)).toEqual([...made.slice(0, 20), made[30]!].map(({ id }) => id));
});

it("another device took away more than what is asked for again at the seam, and nothing is passed over", async () => {
  const bench = new Bench("a");
  const seconds = [...Array.from({ length: 80 }, (_none, n) => n * 3600), ...Array.from({ length: 20 }, (_none, n) => (91 + n) * DAY)];
  const made = seconds.map((ago) => bench.server.add(bench.archive, NOW / 1000 - ago));
  await bench.equal();
  for (const message of made.slice(0, 60)) message.isDead = true;
  expect(await bench.all({ kind: "mailbox", mailboxId: bench.archive })).toEqual(made.map(({ id }) => id));
});

it("shows from the phone down to the second that is said to be there, and not one more", async () => {
  const bench = new Bench("a");
  const made = [0, 1, 2, 3].map((ago) => bench.server.add(bench.inbox, NOW / 1000 - ago).id);
  await bench.equal();
  const { options } = bench.pages as unknown as { options: ConstructorParameters<typeof StoredPages>[0] };
  let from = NOW / 1000 - 1;
  const pages = new StoredPages({ ...options, covered: () => from });
  const first = await pages.page(INBOX, undefined, 9);
  expect([ids(first), first.position, first.more, bench.asked]).toEqual([made.slice(0, 2), 2, true, []]);
  // It says less when it was read than when it was asked.
  const said = [NOW / 1000 - 3, NOW / 1000];
  expect(ids(await new StoredPages({ ...options, covered: () => said.shift() }).page(INBOX, undefined, 9))).toEqual(made.slice(0, 1));
  from = NOW / 1000 + 1;
  expect(ids(await pages.page(INBOX, undefined, 9))).toEqual(made);
  expect(bench.asked).toEqual([0]);
});

it("while it looks at everything again the server is asked, and without it the list stays", async () => {
  const bench = new Bench("a");
  const { id } = bench.server.add(bench.inbox, NOW / 1000);
  await bench.equal();
  bench.server.refill();
  bench.server.between = (name) => {
    if (name === "Email/query") bench.sync.setFront(false);
  };
  expect(await bench.sync.hear()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(bench.sync.status.phase).toBe("checking");
  expect(ids(await bench.page())).toEqual([bench.server.live()[0]!.id]);
  bench.refuses = OFFLINE;
  expect(ids(await bench.page())).toEqual([id]);
});

it("an account that has nothing kept says why it has no list, and a session that ended shows none", async () => {
  const bench = new Bench("a");
  bench.refuses = OFFLINE;
  await expect(bench.page()).rejects.toBe(OFFLINE);
  bench.refuses = undefined;
  bench.server.add(bench.inbox, NOW / 1000);
  await bench.equal();
  const over = new ApiError("invalid-credentials", "over", { status: 401 });
  bench.server.call = () => Promise.reject(over);
  await bench.sync.hear();
  bench.refuses = over;
  await expect(bench.page()).rejects.toBe(over);
});

it("does not stop at a page of which nothing is shown", async () => {
  const bench = new Bench("a");
  const made = [1, 2, 3, 4, 5].map((n) => bench.server.add(bench.inbox, NOW / 1000 - n));
  await bench.equal();
  const pages = new StoredPages({ ...(bench.pages as unknown as { options: ConstructorParameters<typeof StoredPages>[0] }).options, shown: (_view, row) => (row.latest.id === made[4]!.id ? row : undefined) });
  expect(await pages.page(INBOX, undefined, 2)).toMatchObject({ rows: [{ latest: { id: made[4]!.id } }], position: 5, more: false });
});

it("the inboxes of several accounts come together by date, each from its own copy, and one that fails leaves the others", async () => {
  const [ana, eva] = [new Bench("ana"), new Bench("eva")];
  // The same ids at another server are other messages.
  for (const [bench, seconds] of [[ana, [1, 4]], [eva, [2, 3]]] as const) for (const second of seconds) bench.server.add(bench.inbox, NOW / 1000 + second);
  for (const bench of [ana, eva]) await bench.equal();
  const rows = mergePages(await Promise.all([ana.page(), eva.page()]));
  expect(rows.map(({ account, latest }) => `${account} ${latest.id}`)).toEqual(["ana m5", "eva m5", "eva m4", "ana m4"]);
});

it("goes on with the network alone while the copy cannot be used", async () => {
  const bench = new Bench("a");
  const { id } = bench.server.add(bench.inbox, NOW / 1000);
  const pages = new StoredPages({ account: bench.key, mailboxes: () => bench.server.mailboxes(), copy: () => Promise.reject(new StoreError("closed")), network: bench.network, covered: () => null });
  expect(ids(await pages.page(INBOX, undefined, 3))).toEqual([id]);
});

it("a copy of another version, or damaged, begins again once, and any other error erases nothing", async () => {
  for (const [trouble, erased] of [["newer", 1], ["damaged", 1], ["unknown", 0], ["full", 0]] as const) {
    let count = 0;
    const erase = (): Promise<void> => {
      count += 1;
      return Promise.resolve();
    };
    // Only the damaged one is counted.
    const no = (): never => {
      throw new Error("not this one");
    };
    const keeper = { openMail: () => Promise.reject(new StoreError(trouble)), eraseMail: trouble === "damaged" ? no : erase, refillMail: trouble === "damaged" ? erase : no };
    await expect(openCopy(keeper, "s", "a")).rejects.toMatchObject({ trouble });
    expect([trouble, count]).toEqual([trouble, erased]);
  }
});
