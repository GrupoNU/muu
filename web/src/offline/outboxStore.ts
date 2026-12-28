import type { OutboxItem } from "@muu/core/mail/outbox";
import { request, STORE_OUTBOX, withTransaction } from "./idb";

/**
 * The durable queue.
 *
 * Separate from the state machine above so the interesting logic stays pure.
 * Every method resolves rather than rejecting, per `idb.ts` — but note the
 * asymmetry that matters: a failed READ is a cache miss and harmless, while a
 * failed WRITE means a message the user pressed Send on was not persisted.
 * {@link OutboxStore.put} therefore reports its success as a boolean, and the
 * composer refuses to close on false rather than pretending the mail is queued.
 */
export class OutboxStore {
  constructor(
    private readonly db: IDBDatabase,
    private readonly accountId: string,
  ) {}

  /** Persists one item. Returns false when the write did not commit. */
  async put(item: OutboxItem): Promise<boolean> {
    const done = await withTransaction(this.db, [STORE_OUTBOX], "readwrite", async (tx) => {
      await request(tx.objectStore(STORE_OUTBOX).put(item));
      return true;
    });
    return done === true;
  }

  /** Removes an item — a successful send, or the user discarding it. */
  async remove(id: string): Promise<void> {
    await withTransaction(this.db, [STORE_OUTBOX], "readwrite", async (tx) => {
      await request(tx.objectStore(STORE_OUTBOX).delete(id));
    });
  }

  /** Everything queued for this account, oldest first. */
  async list(): Promise<readonly OutboxItem[]> {
    return (await this.read()) ?? [];
  }

  /** The same, or undefined when it cannot be read, for who must not take that for an empty queue. */
  async read(): Promise<readonly OutboxItem[] | undefined> {
    const rows = await withTransaction(this.db, [STORE_OUTBOX], "readonly", async (tx) =>
      (await request(tx.objectStore(STORE_OUTBOX).getAll())) as readonly OutboxItem[],
    );
    return rows
      ?.filter((row) => row.accountId === this.accountId)
      .sort((a, b) => a.queuedAt - b.queuedAt);
  }

  /**
   * Does something that only one tab does at a time, or nothing when another tab
   * is at it: false then. Two tabs with the same queue would send it both. A
   * browser without locks goes on, and what keeps the message from going out twice
   * is its Message-ID.
   */
  async exclusively(work: () => Promise<void>): Promise<boolean> {
    // Older browsers have none, whatever the types say.
    const locks = (navigator as { readonly locks?: LockManager }).locks;
    if (locks === undefined) {
      await work();
      return true;
    }
    let free = false;
    await locks.request(`muu-outbox-${this.accountId}`, { ifAvailable: true }, async (lock) => {
      free = lock !== null;
      if (free) await work();
    });
    return free;
  }

  /**
   * Returns `sending` items to `queued` at startup.
   *
   * A tab closed mid-drain leaves an item marked `sending` with nothing sending
   * it, and that item would be skipped by every future drain — a message stuck
   * forever in a state that looks like progress. Whether it left is not known
   * here. Trying again finds out, by its Message-ID (`sendQueued`). Only when no
   * other tab is sending it right now: see {@link exclusively}.
   *
   * One left by an older version, that queued without a Message-ID, may be of a tab
   * that is still at it. It has the whole list in its memory, so none of that list
   * can be said to be untried (`adoptOld`).
   */
  async reclaimStuck(): Promise<readonly OutboxItem[]> {
    const items = await this.list();
    const stuck = items.filter((item) => item.state === "sending");
    for (const item of stuck) await this.put({ ...item, state: "queued" });
    const isOld = (item: OutboxItem): boolean => item.spec.messageId === undefined;
    if (stuck.some(isOld)) {
      for (const item of items) {
        if (isOld(item) && item.state === "queued" && item.attempts === 0) await this.put({ ...item, attempts: 1 });
      }
    }
    return stuck;
  }
}
