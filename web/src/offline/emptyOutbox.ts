import type { JmapClient } from "@muu/core/api/jmap";
import { adoptOld, drainOutbox } from "@muu/core/mail/outbox";
import { sendQueued } from "@muu/core/mail/queuedSend";

import { messageIdFor } from "../mail/messageId";
import type { OutboxStore } from "./outboxStore";

export interface OutboxWords {
  readonly unsure: string;
  readonly refused: string;
  readonly notStored: string;
}

/**
 * Sends everything the queue is holding, and says how many went. Nothing when
 * another tab is at it.
 *
 * Each message goes in two steps that are written down first (`sendQueued`), so one
 * whose answer was lost, or whose tab was closed, is not sent again.
 */
export async function emptyOutbox(store: OutboxStore, client: JmapClient, words: OutboxWords): Promise<number> {
  let count = 0;
  await store.exclusively(async () => {
    // What an older version of the app left in the queue.
    for (const item of await store.list()) {
      const adopted = adoptOld(item, messageIdFor(item.spec.from[0]?.email ?? ""), words.unsure);
      if (adopted !== undefined) await store.put(adopted);
    }
    const { sent } = await drainOutbox(
      await store.list(),
      (item, save) => sendQueued(client, item, save, words),
      async (item) => {
        // Not written down, it is not asked for: nobody would know that it was.
        if (!(await store.put(item))) throw new Error(words.notStored);
      },
    );
    for (const id of sent) await store.remove(id);
    count = sent.length;
  });
  return count;
}
