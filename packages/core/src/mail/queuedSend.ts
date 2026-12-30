/**
 * How a message of the Outbox goes out: once, whatever happens on the way.
 *
 * An item goes back to the queue when its answer is lost, when its tab is closed
 * and when another tab takes it, and nobody knows then whether it left. It carries
 * its Message-ID from the moment it was queued, and each step is written down
 * before it is asked for (delivery.ts), so the next try finds out what there is.
 */

import type { JmapClient } from "../api/jmap";
import { createMessage, dropTwins, fetchSubmissions, findByMessageId, submitOnce } from "./delivery";
import type { OutboxItem, SaveItem, SendAttempt } from "./outbox";
import type { SetError } from "./write";

export interface QueuedSendWords {
  /** Nobody can say whether it left: the person has to look in Sent. */
  readonly unsure: string;
  readonly refused: string;
}

export async function sendQueued(
  client: JmapClient,
  item: OutboxItem,
  save: SaveItem,
  words: QueuedSendWords,
): Promise<SendAttempt> {
  const { accountId, spec, identityId, sentMailboxId } = item;
  const { messageId } = spec;
  const unsure: SendAttempt = { kind: "failed", error: words.unsure, permanent: true, unsure: true };
  const refused = (error: SetError): SendAttempt => ({ kind: "failed", error: error.description ?? (error.type || words.refused), permanent: true });
  if (messageId === undefined) return unsure;

  let { emailId } = item;
  let current = item;
  if (emailId === undefined && item.asked === true) {
    const earlier = await whatIsThere(client, item, messageId);
    if (earlier.unsure) return unsure;
    ({ emailId } = earlier);
  }
  if (emailId === undefined) {
    current = { ...current, asked: true };
    await save(current);
    const made = await createMessage(client, accountId, { ...spec, messageId });
    if (made.kind === "refused") return refused(made.error);
    ({ emailId } = made);
  }
  if (current.emailId !== emailId) await save({ ...current, asked: true, emailId });

  const result = await submitOnce(client, accountId, { emailId, messageId, identityId, sentMailboxId });
  switch (result.kind) {
    case "refused":
      return refused(result.error);
    case "lost":
    case "held":
      return unsure;
    case "submitted": {
      const { submission } = result;
      // It is on its way. What is left over is not a reason to say otherwise.
      if (item.asked === true || submission.emailId !== emailId) await dropTwins(client, accountId, spec.mailboxId, messageId, submission.emailId).catch(() => undefined);
      const bad = submission.recipients.find((recipient) => recipient.result === "refused");
      if (submission.outcome === "refused") return { kind: "failed", error: bad?.reply ?? words.refused, permanent: true };
      return { kind: "sent" };
    }
  }
}

/**
 * What an earlier try left: the email that was submitted; nothing; or something
 * that nobody can tell. A draft that was never submitted is taken away. It may not
 * say what the item says now, and without it a request that is still on its way
 * finds nothing to send.
 */
async function whatIsThere(client: JmapClient, item: OutboxItem, messageId: string): Promise<{ readonly unsure: boolean; readonly emailId?: string }> {
  const { accountId, spec, sentMailboxId } = item;
  const folders = [spec.mailboxId, ...(sentMailboxId === undefined ? [] : [sentMailboxId])];
  const found = [];
  for (const folder of folders) found.push(...(await findByMessageId(client, accountId, folder, messageId, { far: true })));
  if (found.length === 0) return { unsure: false };
  const { submissions } = await fetchSubmissions(client, accountId, null);
  const submitted = found.find(({ id }) => submissions.some(({ emailId }) => emailId === id));
  if (submitted !== undefined) return { unsure: false, emailId: submitted.id };
  if (found.some(({ isDraft }) => !isDraft)) return { unsure: true };
  await dropTwins(client, accountId, spec.mailboxId, messageId);
  return { unsure: false };
}
