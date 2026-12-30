/**
 * What the person pressed Send on, and did not leave.
 *
 * A message is filed in Sent the moment it is submitted, so there it looks like
 * any other. Three things have to be said about it all the same: that the server is
 * still trying, that it gave up, and that after a restore it cannot tell whether
 * the message left, and does not send it. One with a date is not here while it
 * waits, for it is in Scheduled (`scheduled.ts`).
 */

import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, backRef, type JmapClient } from "../api/jmap";
import { readSubmission } from "./delivery";
import { isScheduled, mayHaveLeft, recipientsOf, responseFor } from "./scheduled";
import { CAP_TRIAGE, sessionHasTriage } from "./triage";

export interface UnsentMessage {
  /** The EmailSubmission id. */
  readonly id: string;
  readonly emailId: string;
  /**
   * "retrying": the server goes on by itself. "failed": it does not any more.
   * "undecided": it may have left before the server was restored, and it waits in
   * Scheduled for its owner.
   */
  readonly kind: "retrying" | "failed" | "undecided";
  readonly subject: string;
  /** For a failed one, the addresses it was not taken for. */
  readonly recipients: readonly string[];
}

/** A failure older than this is not news. The server keeps them for good. */
const NEWS_MS = 14 * 24 * 60 * 60 * 1000;
/** How many of the last messages sent are looked at. */
const LAST_SENT = 50;

type Args = Record<string, unknown>;

/** The failed ones, those nobody can tell about, and the others. The newest first. */
export async function fetchUnsent(
  client: JmapClient,
  accountId: string,
  options: { readonly now: number; readonly undoWindowSeconds: number; readonly signal?: AbortSignal },
): Promise<readonly UnsentMessage[]> {
  const { now, undoWindowSeconds, signal } = options;
  // Only a server that says which have a date can tell one being tried again from
  // one that waits for its day. On an older one those stay in Scheduled.
  const tells = sessionHasTriage(client.currentSession, accountId);
  const caps = [CAP_CORE, CAP_MAIL, CAP_SUBMISSION];
  const list = (undoStatus: string, call: string, more: Args, properties: readonly string[]) =>
    [
      [
        "EmailSubmission/query",
        { accountId, filter: { undoStatus }, sort: [{ property: "sentAt", isAscending: false }], ...more },
        `${call}q`,
      ],
      [
        "EmailSubmission/get",
        {
          accountId,
          ...backRef("ids", { resultOf: `${call}q`, name: "EmailSubmission/query", path: "/ids" }),
          properties: ["id", "emailId", "undoStatus", "sendAt", ...properties],
        },
        call,
      ],
    ] as const;

  const { methodResponses } = await client.call(
    [...list("final", "f", { limit: LAST_SENT }, ["deliveryStatus"]), ...(tells ? list("pending", "p", {}, ["scheduled", "deliveryStatus"]) : [])],
    tells ? [...caps, CAP_TRIAGE] : caps,
    signal,
  );
  const rows = (call: string): readonly Args[] => (responseFor(methodResponses, call).list ?? []) as readonly Args[];

  const failed = rows("f")
    .map(readSubmission)
    // One without a date that can be read is told, rather than kept quiet.
    .filter(({ outcome, sendAt }) => outcome === "refused" && !(now - Date.parse(sendAt) > NEWS_MS));
  const pending = tells ? rows("p") : [];
  const undecided = pending.filter(mayHaveLeft).map(readSubmission);
  // After a failure `sendAt` is the next try, further away than any time to undo.
  const retrying = pending
    .filter((row) => !mayHaveLeft(row) && row.scheduled === false && isScheduled(String(row.sendAt), now, undoWindowSeconds))
    .map(readSubmission);
  const all = [...failed, ...undecided, ...retrying];
  if (all.length === 0) return [];

  // The message may be gone. That it did not leave is told without its subject.
  const ids = [...new Set(all.map(({ emailId }) => emailId))].filter((id) => id !== "");
  const emails = new Map<unknown, Args>();
  try {
    const answer = await client.call(
      [["Email/get", { accountId, ids, properties: ["id", "subject", "to", "cc"] }, "e"]],
      [CAP_CORE, CAP_MAIL],
      signal,
    );
    for (const email of (responseFor(answer.methodResponses, "e").list ?? []) as readonly Args[]) emails.set(email.id, email);
  } catch (error) {
    if (signal?.aborted === true) throw error;
  }
  const subjectOf = (emailId: string): string => {
    const subject = emails.get(emailId)?.subject;
    return typeof subject === "string" ? subject : "";
  };
  return [
    ...failed.map(({ id, emailId, recipients }): UnsentMessage => ({
      id,
      emailId,
      kind: "failed",
      subject: subjectOf(emailId),
      recipients: recipients.filter(({ result }) => result === "refused").map(({ email }) => email),
    })),
    ...undecided.map(({ id, emailId, recipients }): UnsentMessage => ({
      id,
      emailId,
      kind: "undecided",
      subject: subjectOf(emailId),
      recipients: recipients.map(({ email }) => email),
    })),
    ...retrying.map(({ id, emailId }): UnsentMessage => ({
      id,
      emailId,
      kind: "retrying",
      subject: subjectOf(emailId),
      recipients: recipientsOf(emails.get(emailId)),
    })),
  ];
}
