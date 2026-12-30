import { ApiError } from "@muu/core/api/errors";
import type { Email, Mailbox } from "@muu/core/mail/types";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openCopy } from "../store/copy";
import { openDatabase, StoreError, type Connection } from "../store/db";
import type { MailRows } from "../store/mail";
import { nodeDriver } from "../test/database";
import type { AccountKey } from "./accounts";
import { mergePages } from "./mailStore";
import { makeRow } from "./rows";
import { StoredPages, type Page } from "./storedPages";
import { INBOX } from "./view";

const MAILBOXES = ["inbox", "archive", "trash"].map((role) => ({ id: role, name: role, role })) as unknown as readonly Mailbox[];
const mail = (id: string, minute: number, change: Partial<Email> = {}): Email => ({
  id, blobId: `b${id}`, threadId: `t${id}`, mailboxIds: { inbox: true }, keywords: {}, subject: id, preview: "", hasAttachment: false,
  receivedAt: `2026-12-24T12:${String(minute).padStart(2, "0")}:00Z`, from: [{ name: null, email: "bea@example.org" }], ...change,
});

const open: Connection[] = [];
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});

/** An account with its server, that can stop answering, and its copy. */
class Bench {
  readonly key: AccountKey;
  readonly server = new Map<string, Email>();
  refuses: ApiError | undefined;
  readonly asked: string[][] = [];
  private readonly folder = mkdtempSync(join(tmpdir(), "muu-pages-"));
  private made: Promise<MailRows> | undefined;
  readonly pages: StoredPages;

  constructor(name: string) {
    this.key = name as AccountKey;
    this.pages = new StoredPages({
      account: this.key,
      mailboxes: () => MAILBOXES,
      copy: () => (this.made ??= this.openCopy()),
      ask: (ids) => {
        this.asked.push([...ids]);
        return Promise.resolve({ emails: ids.flatMap((id) => this.server.get(id) ?? []), notFound: ids.filter((id) => !this.server.has(id)) });
      },
      network: { page: (_view, after, count) => this.answer(after?.position ?? 0, count) },
    });
  }

  private async openCopy(): Promise<MailRows> {
    const connect = async (): Promise<Connection> => {
      const one = await openDatabase(nodeDriver(), { folder: this.folder, key: "ab".repeat(32), kind: "mail" });
      open.push(one);
      return one;
    };
    return openCopy({ openMail: async () => ({ account: {} as never, writer: await connect(), reader: await connect() }), eraseMail: () => Promise.resolve() }, "s", "a");
  }

  private answer(position: number, count: number): Promise<Page> {
    if (this.refuses !== undefined) return Promise.reject(this.refuses);
    const all = [...this.server.values()].filter(({ mailboxIds }) => mailboxIds?.inbox === true).sort((a, b) => ((a.receivedAt ?? "") < (b.receivedAt ?? "") ? 1 : -1));
    const rows = all.slice(position, position + count).map((email) => makeRow(this.key, email, []));
    return Promise.resolve({ rows, position: position + rows.length, more: position + rows.length < all.length });
  }

  put(...emails: Email[]): void {
    for (const email of emails) this.server.set(email.id, email);
  }

  /** Asks for a page, and waits until it is kept. */
  async page(count = 3, after?: Page): Promise<Page> {
    const last = after?.rows.at(-1);
    const page = await this.pages.page(INBOX, after === undefined || last === undefined ? undefined : { row: last, position: after.position }, count);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return page;
  }
}

const OFFLINE = new ApiError("network", "offline");
const subjects = ({ rows }: Pick<Page, "rows">): readonly unknown[] => rows.map(({ latest }) => latest.id);

it("without an answer, the list is what had come, page after page", async () => {
  const bench = new Bench("a");
  bench.put(...[1, 2, 3, 4, 5].map((n) => mail(`m${n}`, n)));
  await bench.page(3, await bench.page());
  bench.refuses = OFFLINE;
  const first = await bench.page();
  expect(subjects(first)).toEqual(["m5", "m4", "m3"]);
  expect(first.more).toBe(true);
  const second = await bench.page(3, first);
  expect([subjects(second), second.more, second.position]).toEqual([["m2", "m1"], false, 5]);
});

it("an account that has nothing kept says why it has no list, and a session that ended shows none", async () => {
  const bench = new Bench("a");
  bench.refuses = OFFLINE;
  await expect(bench.page()).rejects.toBe(OFFLINE);
  bench.refuses = undefined;
  bench.put(mail("m1", 1));
  await bench.page();
  bench.refuses = new ApiError("invalid-credentials", "over", { status: 401 });
  await expect(bench.page()).rejects.toBe(bench.refuses);
});

it("what a page did not bring is asked for: moved or gone, it leaves the folder, and nothing goes for not having come", async () => {
  const bench = new Bench("a");
  bench.put(...[1, 2, 3, 4].map((n) => mail(`m${n}`, n)));
  await bench.page(9);
  bench.put(mail("m3", 3, { mailboxIds: { archive: true } }));
  bench.server.delete("m2");
  await bench.page(9);
  expect(bench.asked.map((ids) => [...ids].sort())).toEqual([["m2", "m3"]]);
  bench.refuses = OFFLINE;
  expect(subjects(await bench.page(9))).toEqual(["m4", "m1"]);
  const archive = await bench.pages.stored({ kind: "mailbox", mailboxId: "archive" }, undefined, 9);
  expect(subjects(archive!)).toEqual(["m3"]);
});

it("the inboxes of several accounts come together by date, each from its own copy, and one that fails leaves the others", async () => {
  const [ana, eva] = [new Bench("ana"), new Bench("eva")];
  ana.put(mail("m1", 1), mail("m2", 4));
  // The same ids at another server are other messages.
  eva.put(mail("m1", 2, { subject: "of Eva" }), mail("m2", 3));
  for (const bench of [ana, eva]) {
    await bench.page();
    bench.refuses = OFFLINE;
  }
  const rows = mergePages(await Promise.all([ana.page(), eva.page()]));
  expect(rows.map(({ account, latest }) => `${account} ${latest.id}`)).toEqual(["ana m2", "eva m2", "eva m1", "ana m1"]);
});

it("goes on with the network alone while the copy cannot be used", async () => {
  const bench = new Bench("a");
  bench.put(mail("m1", 1));
  const pages = new StoredPages({
    account: bench.key, mailboxes: () => MAILBOXES, copy: () => Promise.reject(new StoreError("closed")), network: bench.pages,
    ask: () => Promise.reject(new Error("nobody asks")),
  });
  expect(subjects(await pages.page(INBOX, undefined, 3))).toEqual(["m1"]);
});

it("a copy of another version, or damaged, begins again once, and any other error erases nothing", async () => {
  for (const [trouble, erased] of [["newer", 1], ["damaged", 1], ["unknown", 0], ["full", 0]] as const) {
    let count = 0;
    const keeper = {
      openMail: () => Promise.reject(new StoreError(trouble)),
      eraseMail: () => {
        count += 1;
        return Promise.resolve();
      },
    };
    await expect(openCopy(keeper, "s", "a")).rejects.toMatchObject({ trouble });
    expect([trouble, count]).toEqual([trouble, erased]);
  }
});
