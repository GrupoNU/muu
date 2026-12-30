import { describe, expect, it } from "vitest";

import { FakeMail } from "../testing/fakeMail";
import { drainOutbox, retryItem, type OutboxItem } from "./outbox";
import { sendQueued } from "./queuedSend";

const WORDS = { unsure: "look in Sent", refused: "refused" };

const ITEM: OutboxItem = {
  id: "ob-1",
  accountId: "a1",
  state: "queued",
  spec: {
    messageId: "one@example.com",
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

/** The queue on a disk, that outlives the tabs that empty it. */
class Queue {
  readonly server = new FakeMail();
  rows = new Map([[ITEM.id, ITEM]]);
  full = false;

  /** A tab empties the queue: everything it does until it is done, or closed. */
  async drain(closed: () => boolean = () => false): Promise<void> {
    const client = this.server.connect();
    const result = await drainOutbox(
      [...this.rows.values()],
      (item, save) => sendQueued(client, item, save, WORDS),
      (item) => {
        if (closed() || this.full) throw new Error("closed");
        this.rows.set(item.id, item);
      },
    );
    if (!closed()) for (const id of result.sent) this.rows.delete(id);
  }

  /** What a tab does with the ones that another left half way. */
  reclaim(): void {
    for (const row of this.rows.values()) if (row.state === "sending") this.rows.set(row.id, { ...row, state: "queued" });
  }

  drafts(): number {
    return [...this.server.emails.values()].filter(({ draft }) => draft).length;
  }
}

it("sends it, and nothing is left of it", async () => {
  const queue = new Queue();
  await queue.drain();
  expect(queue.server.submissions).toHaveLength(1);
  expect([queue.rows.size, queue.drafts()]).toEqual([0, 0]);
});

const METHODS = ["Email/set", "Email/get", "EmailSubmission/get", "EmailSubmission/set", "Email/query"];

describe.each(["the tab goes on", "the tab is closed"])("when a request is lost and %s", (fate) => {
  it.each(METHODS.flatMap((method) => (["before", "after"] as const).flatMap((moment) => [1, 2].map((nth) => [method, moment, nth] as const))))(
    "%s, %s it got there, the %i. time",
    async (method, moment, nth) => {
      const queue = new Queue();
      let seen = 0;
      let closed = false;
      queue.server.weather = (names, before) => {
        if (closed) throw new Error("closed");
        if (!names.includes(method) || before !== (moment === "before")) return;
        seen += 1;
        if (seen !== nth) return;
        closed = fate === "the tab is closed";
        throw new Error("lost");
      };
      await queue.drain(() => closed);
      closed = false;
      for (let turn = 0; turn < 3; turn += 1) {
        queue.reclaim();
        await queue.drain();
      }
      expect(queue.server.submissions).toHaveLength(1);
      expect([queue.rows.size, queue.drafts()]).toEqual([0, 0]);
    },
  );
});

it("is sent once by two tabs that empty the queue at the same time", async () => {
  const queue = new Queue();
  await Promise.all([queue.drain(), queue.drain(), queue.drain()]);
  queue.reclaim();
  await queue.drain();
  expect(queue.server.submissions).toHaveLength(1);
  expect([queue.rows.size, queue.drafts()]).toEqual([0, 0]);
});

it("asks nothing when it could not be written down first", async () => {
  const queue = new Queue();
  queue.full = true;
  await queue.drain();
  expect(queue.server.calls).toEqual([]);
  expect(queue.rows.get(ITEM.id)).toEqual(ITEM);
});

it("sends what it says now, and not an older draft that was left there", async () => {
  // Send was pressed with a connection and no answer came; then it was changed, and queued.
  const queue = new Queue();
  queue.server.handle([["Email/set", { create: { m: { messageId: ["one@example.com"], mailboxIds: { drafts: true } } } }, "c"]]);
  queue.rows.set(ITEM.id, { ...ITEM, asked: true });
  await queue.drain();
  expect(queue.server.submissions.map(({ emailId }) => emailId)).toEqual(["e2"]);
  expect([...queue.server.emails.keys()]).toEqual(["e2"]);
});

it("tells the person when nobody can say, does not try again by itself, and then sends a new one", async () => {
  const queue = new Queue();
  // Filed in Sent by an earlier request, and its record is gone.
  queue.server.emails.set("e9", { messageId: "one@example.com", draft: false, mailbox: "sent" });
  queue.rows.set(ITEM.id, { ...ITEM, asked: true });
  await queue.drain();
  await queue.drain();
  const row = queue.rows.get(ITEM.id);
  expect(row).toMatchObject({ state: "failed", unsure: true, lastError: WORDS.unsure });
  expect(queue.server.submissions).toHaveLength(0);
  queue.rows.set(ITEM.id, retryItem(row!, "two@example.com"));
  await queue.drain();
  expect(queue.server.submissions).toHaveLength(1);
  expect(queue.rows.size).toBe(0);
});

it("keeps what the server refuses, with its words", async () => {
  const queue = new Queue();
  queue.server.refuse = { type: "tooManyRecipients", description: "at most 5" };
  await queue.drain();
  expect(queue.rows.get(ITEM.id)).toMatchObject({ state: "failed", lastError: "at most 5" });
});

it("does not send an item without a Message-ID", async () => {
  const queue = new Queue();
  const { messageId: _none, ...spec } = ITEM.spec;
  queue.rows.set(ITEM.id, { ...ITEM, spec });
  await queue.drain();
  expect(queue.server.calls).toEqual([]);
  expect(queue.rows.get(ITEM.id)).toMatchObject({ state: "failed", unsure: true });
});
