/**
 * Sending a message exactly once, over a connection that can fail at any point.
 *
 * `sendDraft` (write.ts) creates the message and submits it in one request. That
 * is right for a page that stays open to read the answer. On a phone the answer
 * may never come: the train goes into a tunnel, or the system closes the app.
 * Then nobody knows whether the mail left, and asking again sends it twice.
 *
 * So here a message is sent in two steps, and each one can be asked about:
 *
 *   1. {@link createMessage} puts the message in Drafts under a Message-ID that
 *      the CLIENT chose and wrote down first. If the answer is lost,
 *      {@link findByMessageId} says whether it is there.
 *   2. {@link submitOnce} submits it. Before that it asks whether that message
 *      was ever submitted, and it submits on the condition that nothing was
 *      since that question (`ifInState`, RFC 8620 §5.3). A first request that was
 *      only slow, and arrives after the second, finds that something was: the
 *      server refuses it. Calling it again is therefore always safe.
 *
 * This holds as long as a message is submitted by one path only. Whoever wants to
 * send again after an undo makes a new message, with a new Message-ID.
 *
 * What is left is the server's own instant between its two checks, some
 * milliseconds for two requests of the same phone handled at the same time, and
 * the one its outbox documents (internal/submit/doc.go).
 */

import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, backRef, type JmapClient, type JmapInvocation } from "../api/jmap";
import { MailApiError, isMethodError } from "./api";
import { draftObject, readSetResponse, type DraftSpec, type SetError } from "./write";

const CAPS = [CAP_CORE, CAP_MAIL, CAP_SUBMISSION];

/** Codes, and room for one this client has never seen (a phone's app stays installed for years). */
export type UndoStatus = "pending" | "final" | "canceled" | "unknown";

/**
 * What became of a submission.
 * - "waiting": the server has it, and has not handed it over yet.
 * - "accepted": the company's mail server took it. Whether each recipient's did
 *   is not known (RFC 8621 §7.1 calls that "unknown").
 * - "refused": it was not taken, and will not be tried again.
 * - "canceled": it never left.
 * - "unknown": the answer says something this client does not understand.
 */
export type SubmissionOutcome = "waiting" | "accepted" | "refused" | "canceled" | "unknown";

export interface RecipientResult {
  readonly email: string;
  readonly result: "accepted" | "refused" | "unknown";
  /** The mail server's own words, for whoever has to find out why. */
  readonly reply: string;
}

export interface SubmissionRecord {
  readonly id: string;
  readonly emailId: string;
  readonly undoStatus: UndoStatus;
  readonly sendAt: string;
  readonly outcome: SubmissionOutcome;
  readonly recipients: readonly RecipientResult[];
}

type Args = Record<string, unknown>;

/** One call's answer. A method error is thrown with its type, which decides what comes next. */
function answerOf(responses: readonly JmapInvocation[], id: string): Args {
  for (const [name, args, clientId] of responses) {
    if (clientId !== id) continue;
    if (name !== "error") return args;
    const error = isMethodError(args) ? args : undefined;
    throw new MailApiError(error?.description ?? `JMAP method error: ${error?.type ?? "unknown"}`, error);
  }
  throw new MailApiError(`no response for call "${id}"`);
}

const listOf = (args: Args): readonly Args[] => (Array.isArray(args.list) ? (args.list as Args[]) : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

export function readSubmission(raw: Args): SubmissionRecord {
  const said = text(raw.undoStatus);
  const undoStatus: UndoStatus = said === "pending" || said === "final" || said === "canceled" ? said : "unknown";
  const status = typeof raw.deliveryStatus === "object" && raw.deliveryStatus !== null ? raw.deliveryStatus : {};
  const recipients = Object.entries(status as Record<string, Args>).map(([email, item]): RecipientResult => {
    const { delivered } = item;
    // "queued", "yes" and "unknown" are all said of a message that was taken.
    const taken = delivered === "queued" || delivered === "yes" || delivered === "unknown";
    return { email, result: delivered === "no" ? "refused" : taken ? "accepted" : "unknown", reply: text(item.smtpReply) };
  });
  return {
    id: text(raw.id),
    emailId: text(raw.emailId),
    undoStatus,
    sendAt: text(raw.sendAt),
    recipients,
    outcome: outcomeOf(undoStatus, recipients),
  };
}

function outcomeOf(undoStatus: UndoStatus, recipients: readonly RecipientResult[]): SubmissionOutcome {
  switch (undoStatus) {
    case "canceled":
      return "canceled";
    case "pending":
      return "waiting";
    case "unknown":
      return "unknown";
    case "final":
      // It is out of reach, and there is no word yet of how it went.
      if (recipients.length === 0) return "waiting";
      // One refusal is what the person has to hear about.
      if (recipients.some(({ result }) => result === "refused")) return "refused";
      return recipients.every(({ result }) => result === "accepted") ? "accepted" : "unknown";
  }
}

const SUBMISSION_PROPERTIES = ["id", "emailId", "undoStatus", "sendAt", "deliveryStatus"];

/** These submissions, or the account's newest ones, and the state they were read at. */
export async function fetchSubmissions(
  client: JmapClient,
  accountId: string,
  ids: readonly string[] | null,
  signal?: AbortSignal,
): Promise<{ readonly state: string; readonly submissions: readonly SubmissionRecord[] }> {
  const response = await client.call(
    [["EmailSubmission/get", { accountId, ids: ids === null ? null : [...ids], properties: SUBMISSION_PROPERTIES }, "s"]],
    CAPS,
    signal,
  );
  const answer = answerOf(response.methodResponses, "s");
  return { state: text(answer.state), submissions: listOf(answer).map(readSubmission) };
}

/** A message of this mailbox, found by the Message-ID it was given here. */
export interface FoundMessage {
  readonly id: string;
  readonly isDraft: boolean;
}

/** How far back to look. A message just made is at the top, unless it is not there. */
const LOOK_BACK = 50;

/**
 * The messages with this Message-ID among the newest of a folder. The server has
 * no index for that header, so its newest messages are read. There can be two: a
 * request that was taken for lost, and the one that was made in its place.
 */
export async function findByMessageId(
  client: JmapClient,
  accountId: string,
  mailboxId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<readonly FoundMessage[]> {
  const response = await client.call(
    [
      [
        "Email/query",
        {
          accountId,
          filter: { inMailbox: mailboxId },
          sort: [{ property: "receivedAt", isAscending: false }],
          limit: LOOK_BACK,
        },
        "q",
      ],
      [
        "Email/get",
        {
          accountId,
          ...backRef("ids", { resultOf: "q", name: "Email/query", path: "/ids" }),
          properties: ["id", "messageId", "keywords"],
        },
        "g",
      ],
    ],
    CAPS,
    signal,
  );
  const same = (id: unknown): boolean => typeof id === "string" && id.replace(/^<|>$/g, "") === messageId;
  return listOf(answerOf(response.methodResponses, "g"))
    .filter((email) => Array.isArray(email.messageId) && email.messageId.some(same))
    .map((email) => ({
      id: text(email.id),
      isDraft: (email.keywords as Record<string, unknown> | null)?.$draft === true,
    }));
}

export type CreateResult =
  | { readonly kind: "created"; readonly emailId: string }
  /** The server took nothing, and says why. */
  | { readonly kind: "refused"; readonly error: SetError };

/**
 * Puts a message in Drafts. It destroys no earlier revision: that is for after
 * this one is known to be there. A rejection means that nobody knows.
 */
export async function createMessage(
  client: JmapClient,
  accountId: string,
  spec: DraftSpec & { readonly messageId: string },
  signal?: AbortSignal,
): Promise<CreateResult> {
  const response = await client.call(
    [["Email/set", { accountId, create: { message: draftObject(spec) } }, "c"]],
    CAPS,
    signal,
  );
  const outcome = readSetResponse(answerOf(response.methodResponses, "c"));
  const id = outcome.created.message?.id;
  if (typeof id === "string" && id !== "") return { kind: "created", emailId: id };
  const error = outcome.failed.message;
  // Neither made nor refused is an answer nobody can act on: as if none had come.
  if (error === undefined) throw new MailApiError("the server did not say whether it kept the message");
  return { kind: "refused", error };
}

export interface SubmitRequest {
  /** A message that {@link createMessage} made, and that nothing else submits. */
  readonly emailId: string;
  readonly identityId: string;
  /** Where the sent message goes. Not used for one with a date: it stays a draft until then. */
  readonly sentMailboxId: string | undefined;
  /** UTC. Without it the message leaves after the account's own time to undo. */
  readonly sendAt?: string | undefined;
}

export type SubmitResult =
  | { readonly kind: "submitted"; readonly submission: SubmissionRecord }
  | { readonly kind: "refused"; readonly error: SetError }
  /**
   * There is no submission of it on record, and it is not the draft that was
   * made: it is gone, or it is not a draft any more. It is not sent again.
   */
  | { readonly kind: "lost" };

/** Other mail being sent from the same mailbox changes the state too. */
const MOST_TRIES = 6;

/**
 * Submits a message unless it already was, and says what the server has. A
 * rejection means that nobody knows: call it again, whenever, to find out.
 */
export async function submitOnce(
  client: JmapClient,
  accountId: string,
  request: SubmitRequest,
  signal?: AbortSignal,
): Promise<SubmitResult> {
  const { emailId, identityId, sentMailboxId, sendAt } = request;
  for (let tries = 0; tries < MOST_TRIES; tries += 1) {
    // Every submission, and not a filter: this server has none by message, and
    // the state has to be the one the list was read at.
    const { state, submissions } = await fetchSubmissions(client, accountId, null, signal);
    const known = submissions.find((submission) => submission.emailId === emailId);
    if (known !== undefined) return { kind: "submitted", submission: known };

    // The second net. Once submitted it stops being a draft, so one that is not
    // a draft was submitted, whatever became of the record.
    const draft = await client.call(
      [["Email/get", { accountId, ids: [emailId], properties: ["id", "keywords"] }, "g"]],
      CAPS,
      signal,
    );
    const [email] = listOf(answerOf(draft.methodResponses, "g"));
    if ((email?.keywords as Record<string, unknown> | null | undefined)?.$draft !== true) return { kind: "lost" };

    const args: Args = {
      accountId,
      ifInState: state,
      create: { send: { identityId, emailId, ...(sendAt === undefined ? {} : { sendAt }) } },
      ...(sendAt === undefined && sentMailboxId !== undefined
        ? { onSuccessUpdateEmail: { "#send": { mailboxIds: { [sentMailboxId]: true }, "keywords/$draft": null } } }
        : {}),
    };
    let answer: Args;
    try {
      const response = await client.call([["EmailSubmission/set", args, "s"]], CAPS, signal);
      answer = answerOf(response.methodResponses, "s");
    } catch (error) {
      // Something was submitted since: this message by an earlier request, or another one. Look again.
      if (error instanceof MailApiError && error.methodError?.type === "stateMismatch") continue;
      throw error;
    }
    const outcome = readSetResponse(answer);
    const created = outcome.created.send;
    if (created !== undefined) return { kind: "submitted", submission: readSubmission({ ...created, emailId }) };
    const error = outcome.failed.send;
    if (error === undefined) throw new MailApiError("the server did not say whether it took the message");
    return { kind: "refused", error };
  }
  throw new MailApiError("the mailbox did not stay still long enough to send");
}
