import { ApiError } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase, StoreError, type Connection } from "../store/db";
import { nodeDriver } from "../test/database";
import { MailServer } from "../test/mailServer";
import { accountKey } from "./accounts";
import { keepMail, type KeptMail } from "./keptMail";
import type { Pages } from "./storedPages";
import { INBOX } from "./view";

const OFFLINE = new ApiError("network", "offline");
const NOBODY: Pages = { page: () => Promise.reject(OFFLINE) };
const kept: KeptMail<Pages>[] = [];
const open: Connection[] = [];
afterEach(async () => {
  for (const { sync } of kept.splice(0)) sync.close();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (const one of open.splice(0)) await one.close();
});

function phone(): { keep: (signInId: string, server: MailServer) => KeptMail<Pages>; end: (signInId: string) => void } {
  const folder = mkdtempSync(join(tmpdir(), "muu-kept-"));
  const ended = new Set<string>();
  const held = new Map<string, Promise<Connection>>();
  const keeper = {
    openMail: async (signInId: string) => {
      if (ended.has(signInId)) throw new StoreError("closed");
      const writer = await (held.get(signInId) ?? held.set(signInId, openDatabase(nodeDriver(), { folder: mkdtempSync(join(folder, signInId)), key: "ab".repeat(32), kind: "mail" })).get(signInId)!);
      open.push(...(open.includes(writer) ? [] : [writer]));
      return { account: {} as never, writer, reader: writer };
    },
    eraseMail: () => Promise.resolve(),
  };
  return {
    keep: (signInId, server) => {
      const ref = { signInId, server: "https://mail.example.com", accountId: "a1" };
      const client = { call: (calls: never, _using: never, signal: AbortSignal) => server.call(calls, signal), fetchSession: () => server.session() } as unknown as JmapClient;
      const one = keepMail({ keeper, account: { key: accountKey(ref), ref }, client, source: NOBODY, mailboxes: () => [] });
      kept.push(one);
      return one;
    },
    end: (signInId) => ended.add(signInId),
  };
}

const serverWith = (count: number): MailServer => {
  const server = new MailServer();
  const inbox = server.folder("Inbox", "inbox");
  for (let n = 0; n < count; n += 1) server.add(inbox, 1_700_000_000 + n);
  return server;
};

it("shows what is on the phone as soon as the app opens, before any server answers", async () => {
  const server = serverWith(3);
  const { keep } = phone();
  const before = keep("s1", server);
  before.sync.setFront(true);
  expect(await before.sync.hear()).toBe(true);
  while (before.sync.status.phase !== "equal") await new Promise((resolve) => setImmediate(resolve));
  before.sync.close();
  server.fault = () => "before";
  const after = keep("s1", server);
  expect((await after.source.page(INBOX, undefined, 9)).rows).toHaveLength(3);
  // And what changes is said.
  expect(after.sync.folders).toHaveLength(1);
});

it("two sign-ins with the same account id do not share a message", async () => {
  const { keep } = phone();
  const [one, other] = [keep("s1", serverWith(2)), keep("s2", serverWith(0))];
  for (const { sync } of [one, other]) {
    sync.setFront(true);
    await sync.hear();
  }
  while ([one, other].some(({ sync }) => sync.status.phase !== "equal")) await new Promise((resolve) => setImmediate(resolve));
  expect((await one.source.page(INBOX, undefined, 9)).rows).toHaveLength(2);
  expect((await other.source.page(INBOX, undefined, 9)).rows).toHaveLength(0);
});

it("a sign-in that ended opens nothing, and only the server could answer", async () => {
  const { keep, end } = phone();
  end("s1");
  const { sync, source } = keep("s1", serverWith(2));
  sync.setFront(true);
  expect(await sync.hear()).toBe(false);
  expect(sync.status.trouble).toBe("store");
  await expect(source.page(INBOX, undefined, 9)).rejects.toBe(OFFLINE);
});
