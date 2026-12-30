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
 * Two requests of the same phone handled at the same instant could both pass
 * that condition. The server lets an email, and a Message-ID, have one submission
 * that counts, and answers the second with the one there is (`alreadyExists`). What is left is the
 * instant its outbox documents (internal/submit/doc.go).
 *
 * An id is not a message. A server restored from a backup gives its numbers out
 * again, and one written down before may name somebody else's mail: before
 * something is submitted, called back or thrown away by its id, it has to carry
 * the Message-ID it was made under ({@link isMessage}).
 */

import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, backRef, type JmapClient, type JmapInvocation } from "../api/jmap";
import { MailApiError, isMethodError } from "./api";
import { cancelSubmission, destroyMessages, draftObject, readSetResponse, sendDraft, type DraftSpec, type SendResult, type SetError } from "./write";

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

/** A Message-ID for a message about to be sent, to be written down before anything is asked. */
export function newMessageId(random: string, address: string): string {
  const domain = address.slice(address.lastIndexOf("@") + 1);
  return `${random}@${domain === "" ? "muu.invalid" : domain}`;
}

const bare = (id: string): string => id.replace(/^<|>$/g, "");

/** The Message-ID of an email, or "" for the few that have none. */
export function messageIdOf(email: { readonly messageId?: unknown }): string {
  const [first] = Array.isArray(email.messageId) ? (email.messageId as unknown[]) : [];
  return typeof first === "string" ? bare(first) : "";
}

/** Whether this is the message that was meant, and not another one that has its id now. */
export const isMessage = (email: { readonly messageId?: unknown }, messageId: string): boolean =>
  messageIdOf(email) === messageId;

/** How far back to look: what was just made is at the top, unless it is not there. */
const LOOK_BACK = 50;
/** And for one that has to be there, or it would be made again. */
const LOOK_FAR = 2000;
const PAGE = 250;

/**
 * The messages with this Message-ID in a folder, among its newest ones. The server
 * has no index for that header, so they are read. There can be two: a request that
 * was taken for lost, and the one that was made in its place.
 *
 * With `far`, it goes on through older ones until it finds it.
 */
export async function findByMessageId(
  client: JmapClient,
  accountId: string,
  mailboxId: string,
  messageId: string,
  options: { readonly far?: boolean; readonly signal?: AbortSignal } = {},
): Promise<readonly FoundMessage[]> {
  let limit = LOOK_BACK;
  for (let position = 0; ; position += limit, limit = PAGE) {
    const { found, seen } = await lookThrough(client, accountId, mailboxId, messageId, position, limit, options.signal);
    if (found.length > 0 || options.far !== true || seen < limit || position + limit >= LOOK_FAR) return found;
  }
}

async function lookThrough(
  client: JmapClient,
  accountId: string,
  mailboxId: string,
  messageId: string,
  position: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly found: readonly FoundMessage[]; readonly seen: number }> {
  const response = await client.call(
    [
      [
        "Email/query",
        {
          accountId,
          filter: { inMailbox: mailboxId },
          sort: [{ property: "receivedAt", isAscending: false }],
          position,
          limit,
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
  const list = listOf(answerOf(response.methodResponses, "g"));
  return {
    found: list.filter((email) => isMessage(email, messageId)).map((email) => ({ id: text(email.id), isDraft: isDraft(email) })),
    seen: list.length,
  };
}

const isDraft = (email: Args): boolean => (email.keywords as Record<string, unknown> | null | undefined)?.$draft === true;

/**
 * What the server has of a submission that this phone made: undefined when there
 * is nothing by that id, or when it is about another message.
 */
export async function ownSubmission(
  client: JmapClient,
  accountId: string,
  made: { readonly submissionId: string; readonly emailId: string; readonly messageId: string },
  signal?: AbortSignal,
): Promise<SubmissionRecord | undefined> {
  const { submissionId, emailId, messageId } = made;
  const { email, submissions } = await read(client, accountId, emailId, [submissionId], signal);
  const [submission] = submissions;
  return submission?.emailId === emailId && isNoOther(email, messageId) ? submission : undefined;
}

/**
 * Whether nothing says that it is another message. The email of a submission may
 * be gone, and is not missed: one with a date leaves it behind when it goes, the
 * person may have deleted it, and the server loses sight of one for a moment.
 */
const isNoOther = (email: Args | undefined, messageId: string): boolean => email === undefined || isMessage(email, messageId);

/**
 * An email, and then its submissions: these, or the newest ones. In that order. A
 * request that arrives in between is seen in the second, and an email that is no
 * longer a draft always has its submission next to it.
 */
async function read(
  client: JmapClient,
  accountId: string,
  emailId: string,
  submissionIds: readonly string[] | null,
  signal: AbortSignal | undefined,
): Promise<{ readonly email: Args | undefined; readonly state: string; readonly submissions: readonly SubmissionRecord[] }> {
  const response = await client.call(
    [
      ["Email/get", { accountId, ids: [emailId], properties: ["id", "keywords", "messageId"] }, "g"],
      ["EmailSubmission/get", { accountId, ids: submissionIds, properties: SUBMISSION_PROPERTIES }, "s"],
    ],
    CAPS,
    signal,
  );
  const answer = answerOf(response.methodResponses, "s");
  return {
    email: listOf(answerOf(response.methodResponses, "g"))[0],
    state: text(answer.state),
    submissions: listOf(answer).map(readSubmission),
  };
}

/** Every submission that has not left yet, however long ago it was made. */
export async function fetchPending(client: JmapClient, accountId: string, signal?: AbortSignal): Promise<readonly SubmissionRecord[]> {
  const response = await client.call(
    [
      ["EmailSubmission/query", { accountId, filter: { undoStatus: "pending" } }, "q"],
      [
        "EmailSubmission/get",
        {
          accountId,
          ...backRef("ids", { resultOf: "q", name: "EmailSubmission/query", path: "/ids" }),
          properties: SUBMISSION_PROPERTIES,
        },
        "s",
      ],
    ],
    CAPS,
    signal,
  );
  return listOf(answerOf(response.methodResponses, "s")).map(readSubmission);
}

/** Calls back a submission seen in a list, if it still is the one of that email. */
export async function cancelSubmissionOf(
  client: JmapClient,
  accountId: string,
  submissionId: string,
  emailId: string,
): Promise<boolean> {
  const { submissions } = await fetchSubmissions(client, accountId, [submissionId]);
  if (submissions[0]?.emailId !== emailId) return false;
  const { failed } = await cancelSubmission(client, accountId, submissionId);
  return failed[submissionId] === undefined;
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
  /** The one it was made under. */
  readonly messageId: string;
  readonly identityId: string;
  /** Where the sent message goes. One with a date stays a draft until then: the server sees to it. */
  readonly sentMailboxId: string | undefined;
  /** UTC. Without it the message leaves after the account's own time to undo. */
  readonly sendAt?: string | undefined;
  /**
   * Asked right before submitting, when it is known that nothing was: false, and
   * it is not submitted ("held").
   */
  readonly allow?: () => Promise<boolean>;
}

export type SubmitResult =
  /** Perhaps of another email than the one asked for, with the same Message-ID. */
  | { readonly kind: "submitted"; readonly submission: SubmissionRecord }
  | { readonly kind: "refused"; readonly error: SetError }
  /** `allow` said no. It is a draft still. */
  | { readonly kind: "held" }
  /**
   * There is no submission of it on record, and it is not the draft that was
   * made: it is gone, it is not a draft any more, or its id is another message's.
   * It is not sent again.
   */
  | { readonly kind: "lost" };

/**
 * The submission that the server refused a second one for, once it is seen that it
 * is of this message. It got there at the same time, or so long ago that it is not
 * among the newest ones. Or it is of another email with this Message-ID: one that
 * this client made before, and forgot.
 */
async function earlierOne(
  client: JmapClient,
  accountId: string,
  submissionId: string | undefined,
  { emailId, messageId, sentMailboxId }: SubmitRequest,
  signal: AbortSignal | undefined,
): Promise<SubmissionRecord | undefined> {
  if (submissionId === undefined) return undefined;
  const [earlier] = (await fetchSubmissions(client, accountId, [submissionId], signal)).submissions;
  if (earlier === undefined || earlier.emailId === emailId) return earlier;
  const { email } = await read(client, accountId, earlier.emailId, [], signal);
  if (email !== undefined) return isMessage(email, messageId) ? earlier : undefined;
  // Without the email, the copy in Sent is what says so.
  const copies =
    sentMailboxId === undefined
      ? []
      : await findByMessageId(client, accountId, sentMailboxId, messageId, { far: true, ...(signal === undefined ? {} : { signal }) });
  return copies.length > 0 ? earlier : undefined;
}

/**
 * Sends a message in one request, for somebody who is waiting with the window open
 * and presses the button again when no answer comes. Under the same Message-ID the
 * server takes one of the two. `already` says that it was the earlier one, with
 * what was written then.
 */
export async function sendNow(
  client: JmapClient,
  accountId: string,
  spec: DraftSpec & { readonly messageId: string },
  options: Parameters<typeof sendDraft>[3],
): Promise<SendResult & { readonly already: boolean }> {
  const sent = await sendDraft(client, accountId, spec, options);
  const error = Object.values(sent.outcome.failed).find(({ type }) => type === "alreadyExists");
  if (sent.submission !== undefined || sent.emailId === undefined || error === undefined) return { ...sent, already: false };
  const request = { emailId: sent.emailId, messageId: spec.messageId, identityId: options.identityId, sentMailboxId: options.sentMailboxId };
  const earlier = await earlierOne(client, accountId, error.existingId, request, options.signal);
  if (earlier === undefined) return { ...sent, already: false };
  // The draft that this request made is one too many.
  await dropTwins(client, accountId, spec.mailboxId, spec.messageId, earlier.emailId).catch(() => undefined);
  const undoStatus = earlier.undoStatus === "unknown" ? "final" : earlier.undoStatus;
  return { ...sent, submission: { id: earlier.id, undoStatus, sendAt: earlier.sendAt }, emailId: earlier.emailId, already: true };
}

/**
 * Takes away the drafts with this Message-ID but one: what a request left that was
 * taken for lost. Into Trash and out of it, for they are copies nobody wrote.
 */
export async function dropTwins(
  client: JmapClient,
  accountId: string,
  draftsMailboxId: string,
  messageId: string,
  keep?: string,
): Promise<void> {
  const twins = (await findByMessageId(client, accountId, draftsMailboxId, messageId)).filter(({ id, isDraft: draft }) => draft && id !== keep);
  if (twins.length === 0) return;
  const ids = twins.map(({ id }) => id);
  await destroyMessages(client, accountId, ids);
  await destroyMessages(client, accountId, ids);
}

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
  const { emailId, messageId, identityId, sentMailboxId, sendAt } = request;
  for (let tries = 0; tries < MOST_TRIES; tries += 1) {
    // Every submission, and not a filter: this server has none by message, and
    // the state has to be the one the list was read at.
    const { email, state, submissions } = await read(client, accountId, emailId, null, signal);
    const known = submissions.find((submission) => submission.emailId === emailId);
    if (known !== undefined) return isNoOther(email, messageId) ? { kind: "submitted", submission: known } : { kind: "lost" };

    // The second net. Once submitted it stops being a draft, so one that is not
    // a draft was submitted, whatever became of the record.
    if (email === undefined || !isDraft(email) || !isMessage(email, messageId)) return { kind: "lost" };
    if (request.allow !== undefined && !(await request.allow())) return { kind: "held" };

    const args: Args = {
      accountId,
      ifInState: state,
      create: { send: { identityId, emailId, ...(sendAt === undefined ? {} : { sendAt }) } },
      // With a date too. The server leaves the draft where it is until then
      // (RFC 8621 §7.5 is suspended for those), and it is the one that knows: a
      // date that by its clock has passed is a message like any other. Without a
      // Sent folder it stays where it is, and stops looking like something to send.
      onSuccessUpdateEmail: {
        "#send": { ...(sentMailboxId === undefined ? {} : { mailboxIds: { [sentMailboxId]: true } }), "keywords/$draft": null },
      },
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
    if (error.type !== "alreadyExists") return { kind: "refused", error };
    const earlier = await earlierOne(client, accountId, error.existingId, request, signal);
    return earlier === undefined ? { kind: "lost" } : { kind: "submitted", submission: earlier };
  }
  throw new MailApiError("the mailbox did not stay still long enough to send");
}
