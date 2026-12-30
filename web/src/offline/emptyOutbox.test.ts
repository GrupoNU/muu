import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OutboxItem } from "@muu/core/mail/outbox";
import { FakeMail } from "@muu/core/testing/fakeMail";
import { FakeIndexedDB, installKeyRange } from "../test/fakeIndexedDB";
import { emptyOutbox } from "./emptyOutbox";
import { openDatabase, SCHEMA_VERSION } from "./idb";
import { OutboxStore } from "./outboxStore";

/** The queue on a real store and against a server that has its rules: a message goes once. */

const WORDS = { unsure: "look in Sent", refused: "refused", notStored: "not stored" };

const OLD: OutboxItem = {
  id: "ob-1",
  accountId: "a1",
  state: "queued",
  spec: {
    mailboxId: "drafts",
    from: [{ name: null, email: "ana@example.com" }],
    to: [{ name: null, email: "bea@example.org" }],
    cc: [],
    bcc: [],
    subject: "x",
    text: "x",
    attachments: [],
  },
  identityId: "primary",
  sentMailboxId: "sent",
  queuedAt: 1,
  attempts: 0,
  lastError: undefined,
  subject: "x",
  recipients: ["bea@example.org"],
};
const ITEM: OutboxItem = { ...OLD, spec: { ...OLD.spec, messageId: "one@example.com" } };

let restoreKeyRange: () => void;
let server: FakeMail;
let store: OutboxStore;

beforeEach(async () => {
  restoreKeyRange = installKeyRange();
  const db = await openDatabase(new FakeIndexedDB() as unknown as IDBFactory, `outbox-${String(Math.random())}`, SCHEMA_VERSION);
  store = new OutboxStore(db!, "a1");
  server = new FakeMail();
});
afterEach(() => {
  restoreKeyRange();
  vi.unstubAllGlobals();
});

it("sends what is waiting, and leaves nothing", async () => {
  await store.put(ITEM);
  expect(await emptyOutbox(store, server.client, WORDS)).toBe(1);
  expect(server.submissions).toHaveLength(1);
  expect(await store.list()).toEqual([]);
});

it("sends once what a closed tab had already sent", async () => {
  await store.put(ITEM);
  server.weather = (names, before) => {
    if (!before && names.includes("EmailSubmission/set")) throw new Error("closed");
  };
  expect(await emptyOutbox(store, server.client, WORDS)).toBe(0);
  // What the closed tab left behind.
  const [left] = await store.list();
  await store.put({ ...left!, state: "sending" });
  server.weather = () => undefined;
  await store.reclaimStuck();
  expect(await emptyOutbox(store, server.connect(), WORDS)).toBe(1);
  expect(server.submissions).toHaveLength(1);
  expect(await store.list()).toEqual([]);
});

it("is emptied once by two tabs, in a browser without locks", async () => {
  vi.stubGlobal("navigator", {});
  await store.put(ITEM);
  await Promise.all([emptyOutbox(store, server.connect(), WORDS), emptyOutbox(store, server.connect(), WORDS)]);
  expect(server.submissions).toHaveLength(1);
  expect([...server.emails.values()].filter(({ draft }) => draft)).toEqual([]);
});

it("is left to the tab that is at it", async () => {
  const held = new Set<string>();
  const locks = {
    request: async (name: string, options: { ifAvailable: boolean }, work: (lock: object | null) => Promise<void>) => {
      expect(options.ifAvailable).toBe(true);
      if (held.has(name)) return work(null);
      held.add(name);
      try {
        await work({});
      } finally {
        held.delete(name);
      }
    },
  };
  vi.stubGlobal("navigator", { locks });
  await store.put(ITEM);
  const counts = await Promise.all([emptyOutbox(store, server.connect(), WORDS), emptyOutbox(store, server.connect(), WORDS)]);
  expect(counts).toEqual([1, 0]);
  expect(server.calls.filter(([name]) => name === "Email/set")).toHaveLength(1);
});

describe("what an older version queued", () => {
  it("goes out, under a Message-ID, when it was never tried", async () => {
    await store.put(OLD);
    expect(await emptyOutbox(store, server.client, WORDS)).toBe(1);
    expect([...server.messages.values()]).toEqual([expect.stringMatching(/^[0-9a-f]{32}@example\.com$/)]);
  });

  it("waits for the person, all of it, when a tab of that version was in the middle of sending it", async () => {
    // It has the whole list in its memory, and goes on with it.
    await store.put({ ...OLD, state: "sending", attempts: 1 });
    await store.put({ ...OLD, id: "ob-2", queuedAt: 2 });
    await store.put({ ...ITEM, id: "ob-3", queuedAt: 3 });
    await store.reclaimStuck();
    expect(await emptyOutbox(store, server.client, WORDS)).toBe(1);
    expect([...server.messages.values()]).toEqual(["one@example.com"]);
    expect(await store.list()).toMatchObject([
      { id: "ob-1", state: "failed", unsure: true },
      { id: "ob-2", state: "failed", unsure: true },
    ]);
  });

  it.each(["queued", "sending"] as const)("waits for the person when it was tried and may have left: %s", async (state) => {
    await store.put({ ...OLD, state, attempts: 1 });
    await store.reclaimStuck();
    expect(await emptyOutbox(store, server.client, WORDS)).toBe(0);
    expect(server.calls).toEqual([]);
    expect(await store.list()).toMatchObject([{ state: "failed", unsure: true, lastError: WORDS.unsure }]);
  });
});
