import { describe, expect, it, vi } from "vitest";

import type { OutboxItem } from "@muu/core/mail/outbox";
import { FakeIndexedDB } from "../test/fakeIndexedDB";
import { countRows, openDatabase, SCHEMA_VERSION, STORE_OUTBOX } from "./idb";
import { OutboxStore } from "./outboxStore";
import { confirmSignOutWithOutbox } from "./signOutGuard";

/**
 * Sign-out erases the outbox with the rest of the offline database (AUTH-6),
 * and a message in the outbox is one the user pressed Send on and believes is
 * on its way. So a deliberate sign-out with anything unsent ASKS first, and
 * only an explicit yes discards it.
 */

const item = (id: string, state: OutboxItem["state"] = "queued"): OutboxItem =>
  ({ id, state }) as unknown as OutboxItem;

const nothing = () => Promise.resolve(0);

describe("confirmSignOutWithOutbox", () => {
  it("signs out without asking when nothing is unsent", async () => {
    const ask = vi.fn(() => Promise.resolve(false));
    await expect(
      confirmSignOutWithOutbox({ outbox: { read: () => Promise.resolve([]) }, count: nothing, ask }),
    ).resolves.toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks with the number of unsent messages, failed ones included", async () => {
    const ask = vi.fn(() => Promise.resolve(true));
    const outbox = { read: () => Promise.resolve([item("1"), item("2", "failed")]) };
    await expect(confirmSignOutWithOutbox({ outbox, count: nothing, ask })).resolves.toBe(true);
    expect(ask).toHaveBeenCalledWith(2);
  });

  it("stays signed in when the user declines", async () => {
    const outbox = { read: () => Promise.resolve([item("1")]) };
    await expect(
      confirmSignOutWithOutbox({ outbox, count: nothing, ask: () => Promise.resolve(false) }),
    ).resolves.toBe(false);
  });

  it("reads the queue fresh rather than trusting the rendered copy", async () => {
    // The rendered list can lag a just-queued message; the store cannot.
    const ask = vi.fn(() => Promise.resolve(true));
    const outbox = { read: () => Promise.resolve([item("1"), item("2"), item("3")]) };
    await confirmSignOutWithOutbox({ outbox, count: nothing, ask });
    expect(ask).toHaveBeenCalledWith(3);
  });

  it("looks for itself when the store is not open here, or not yet", async () => {
    const ask = vi.fn(() => Promise.resolve(true));
    await confirmSignOutWithOutbox({ outbox: undefined, count: () => Promise.resolve(1), ask });
    expect(ask).toHaveBeenCalledWith(1);
    ask.mockClear();
    await expect(confirmSignOutWithOutbox({ outbox: undefined, count: nothing, ask })).resolves.toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it("does not take a queue that cannot be read for an empty one", async () => {
    // A newer version of the app has it, or the browser failed.
    const ask = vi.fn(() => Promise.resolve(false));
    const unreadable = { read: () => Promise.resolve(undefined) };
    await expect(confirmSignOutWithOutbox({ outbox: unreadable, count: () => Promise.resolve(undefined), ask })).resolves.toBe(false);
    expect(ask).toHaveBeenCalledWith(undefined);
  });

  it("asks when a real store was taken over by a newer version", async () => {
    const factory = new FakeIndexedDB() as unknown as IDBFactory;
    const db = await openDatabase(factory);
    const outbox = new OutboxStore(db!, "a1");
    await outbox.put({ ...item("1"), accountId: "a1", queuedAt: 1 });
    (await openDatabase(factory, undefined, SCHEMA_VERSION + 1))?.close();
    const ask = vi.fn(() => Promise.resolve(false));
    await confirmSignOutWithOutbox({ outbox, count: () => countRows(factory, STORE_OUTBOX), ask });
    expect(ask).toHaveBeenCalledWith(undefined);
  });
});
