import type { OutboxStore } from "./outboxStore";

/**
 * The checkpoint in front of a deliberate sign-out when mail is still unsent
 * (security audit 2026-12-15, AUTH-6 / CONT-4).
 *
 * Signing out now deletes the offline database WHOLE (`wipe.ts`), and the
 * outbox lives in it. Keeping the outbox alone would leave plaintext messages
 * on a possibly shared device until the same account signed in again — the
 * very leak the wipe closes — so the queue goes too. What makes that
 * acceptable is that it never happens silently: a user with N unsent messages
 * is told so and chooses. Declining keeps them signed in, with the queue
 * intact, to send it once the connection is back.
 *
 * Every message in the queue counts, `failed` included: a failed item is still
 * a message the user wrote and has not delivered. And a queue that cannot be read
 * is not an empty one: the person is asked, without a number.
 *
 * Resolves `true` when sign-out should proceed.
 */
export async function confirmSignOutWithOutbox({
  outbox,
  count,
  ask,
}: {
  /** The store, read fresh: the rendered list can lag a just-queued item. */
  readonly outbox: Pick<OutboxStore, "read"> | undefined;
  /** Counts what is waiting without the store: it is not open yet, or was closed. */
  readonly count: () => Promise<number | undefined>;
  /** Shows the confirmation for `unsent` messages, or nobody knows how many; resolves the answer. */
  readonly ask: (unsent: number | undefined) => Promise<boolean>;
}): Promise<boolean> {
  const unsent = (await outbox?.read())?.length ?? (await count());
  return unsent === 0 || ask(unsent);
}
