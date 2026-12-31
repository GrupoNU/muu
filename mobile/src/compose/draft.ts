import { isValidEmail } from "@muu/core/mail/addresses";
import { textToHtml, type ComposeIntent } from "@muu/core/mail/quoting";
import type { EmailAddress } from "@muu/core/mail/types";
import type { DraftSpec } from "@muu/core/mail/write";

import type { AccountRef } from "../state/accounts";
import { isBlank, readRichText, toHtml, toText, type RichText } from "./richText";

export type Person = EmailAddress;
export type RecipientField = "to" | "cc" | "bcc";
export const RECIPIENT_FIELDS: readonly RecipientField[] = ["to", "cc", "bcc"];

/** Why a file is not going with the message, as codes. */
export type FileProblem = "tooLarge" | "tooMuch" | "blocked" | "gone" | "refused" | "unreadable" | "noRoom";

export interface DraftFile {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  /** Our copy, until a message on the server has it. */
  readonly copy?: string;
  /** On the server. */
  readonly blobId?: string;
  /** A picture inside the quoted message, that refers to it by this name. */
  readonly cid?: string;
  readonly problem?: FileProblem;
  /** Where the camera app was asked to leave it. Nobody knows yet whether it did. */
  readonly awaited?: string;
  /** A photo that may say where it was taken: nobody could take that out of it. */
  readonly located?: true;
}

export interface SignatureText {
  readonly text: string;
  readonly html: string;
}

/**
 * On its way out. Each stage is written on the phone BEFORE what it names is
 * asked of the server, so that whoever finds it later knows what may have
 * happened, and asks instead of repeating (@muu/core/mail/delivery).
 */
export type Sending = {
  /** UTC, for a message with a date. */
  readonly sendAt?: string;
  /** Not asked for by then, it does not leave: it is a draft again. By this phone's clock. */
  readonly until?: number;
  /** The person wants it back. What has not left does not leave. */
  readonly stop?: true;
} & (
  /** The Message-ID it goes under, from the press of the button to the end, however many tries it takes. */
  | { readonly stage: "queued"; readonly messageId: string }
  /** It may be in Drafts, under this Message-ID, and nowhere else. */
  | { readonly stage: "creating"; readonly messageId: string }
  /** It is in Drafts, and it may have been submitted. */
  | { readonly stage: "submitting"; readonly messageId: string; readonly emailId: string }
  /** The server has it. */
  | { readonly stage: "submitted"; readonly messageId: string; readonly emailId: string; readonly submissionId: string }
  /** It left, or it has its date. Only its earlier copies are still there, and look like something to send. */
  | { readonly stage: "gone"; readonly messageId: string; readonly emailId: string }
  /** It was not sent, and it will not be until the person does something. */
  | { readonly stage: "refused"; readonly code: string; readonly detail?: string }
);

/** A message on the server, by the id it got and the Message-ID it was made under. */
export interface MadeMessage {
  readonly emailId: string;
  readonly messageId: string;
}

/** A message in Drafts that holds this one, or an earlier state of it. */
export interface ServerCopy {
  readonly emailId: string;
  /**
   * "" for one that has none. Nothing is done to the message with that id unless
   * this is its Message-ID: a server restored from a backup gives its ids out again.
   */
  readonly messageId?: string;
  /** This phone made it, and nobody else has seen it but as a copy of this. */
  readonly ours: boolean;
}

/**
 * A message somebody is writing. It belongs to one account, by its full name:
 * server, sign-in and account (A-M7). Nothing here is ever sent from "the active
 * account".
 */
export interface LocalDraft {
  readonly version: 1;
  readonly id: string;
  readonly account: AccountRef;
  readonly intent: ComposeIntent;
  readonly identityId?: string;
  readonly to: readonly Person[];
  readonly cc: readonly Person[];
  readonly bcc: readonly Person[];
  /** What is in the boxes and is not an address yet. */
  readonly typed: Readonly<Partial<Record<RecipientField, string>>>;
  readonly subject: string;
  readonly body: RichText;
  readonly signature?: SignatureText;
  /** The quoted message is in a file of its own: it can be long, and never changes. */
  readonly quoted?: true;
  readonly inReplyTo?: readonly string[];
  readonly references?: readonly string[];
  /** Where the answer goes because the message asks for it, and the sender's address is not. */
  readonly strangers?: readonly string[];
  /** Another app or a link began it. What of it is not here: files that were not taken, and the end of what was too long. */
  readonly outside?: { readonly refused: number; readonly isCut: boolean };
  /** Written elsewhere with a design that the editor does not have. */
  readonly simplified?: true;
  readonly files: readonly DraftFile[];

  /** One more with each change. */
  readonly edits: number;
  /** Its copy in Drafts, and how many edits it had. */
  readonly saved?: ServerCopy & { readonly edits: number };
  /** A copy that may have been made: its answer did not come. */
  readonly creating?: string;
  /** Earlier copies, to take away once there is a newer one. */
  readonly old?: readonly ServerCopy[];
  /** A message that was called back, still among the sent ones on the server. */
  readonly refile?: MadeMessage;
  /** Sent, thrown away or changed from another device. */
  readonly changedElsewhere?: true;
  readonly sending?: Sending;
  /**
   * Somebody was writing it. When this is found on starting, the system closed the
   * app in the middle, and the person has to find it again without looking for it.
   */
  readonly onScreen?: true;
  /**
   * It was to go out, and is a draft without anybody asking. Until somebody opens it, it is told.
   * `true`: this phone lost where it was. `late`: it could not leave in time. `check`: written on a
   * notice, it would go to somebody whom the notice did not show.
   */
  readonly cameBack?: true | "late" | "check";
  /** Written on a notice: what is told there of it (src/push/acts.ts). `told`: the last. */
  readonly notice?: { readonly act: string; readonly told?: string };
  /** Thrown away by the person. It is here until its copy on the server is too. */
  readonly discarded?: true;
  readonly updatedAt: number;
}

/**
 * The same message with nothing of it on its way: it leaves when somebody presses Send
 * again, and not before. What it may have left on the server is looked for first, so that
 * one that had been sent says "sent, changed or thrown away on another device".
 */
export function asDraft(draft: LocalDraft): LocalDraft {
  const { sending } = draft;
  // One that left only has earlier copies to take away, and one that was refused waits for the person.
  if (sending === undefined || sending.stage === "gone" || sending.stage === "refused") return draft;
  const { sending: _sending, saved, ...rest } = draft;
  const old = [...(draft.old ?? []), ...(saved === undefined ? [] : [{ emailId: saved.emailId, ours: saved.ours, ...(saved.messageId === undefined ? {} : { messageId: saved.messageId }) }])];
  if (sending.stage === "queued" || sending.stage === "creating") {
    return { ...rest, ...(saved === undefined ? {} : { saved }), creating: sending.messageId, cameBack: true };
  }
  const { emailId, messageId } = sending;
  return { ...rest, cameBack: true, saved: { emailId, messageId, ours: true, edits: draft.edits }, ...(old.length === 0 ? {} : { old }) };
}

export interface Quote {
  readonly html: string;
  readonly text: string;
}

export const allRecipients = (draft: Pick<LocalDraft, RecipientField>): readonly Person[] =>
  RECIPIENT_FIELDS.flatMap((field) => draft[field]);

/** Nothing the person would miss. Whatever they changed in an answer is kept. */
export const isEmptyDraft = (draft: LocalDraft): boolean =>
  draft.edits === 0 ||
  (draft.intent === "new" &&
    allRecipients(draft).length === 0 &&
    draft.subject.trim() === "" &&
    isBlank(draft.body) &&
    draft.files.length === 0 &&
    Object.values(draft.typed).every((typed) => typed.trim() === ""));

/** What has to be solved before sending, in the order it is asked. */
export type Obstacle = "noRecipients" | "badAddress" | "files";

export function obstacleTo(draft: LocalDraft): Obstacle | undefined {
  // What was typed and never became an address is not left out in silence.
  if (Object.values(draft.typed).some((typed) => typed.trim() !== "")) return "badAddress";
  const people = allRecipients(draft);
  if (people.length === 0) return "noRecipients";
  if (people.some(({ email }) => !isValidEmail(email))) return "badAddress";
  if (draft.files.some(({ problem }) => problem !== undefined)) return "files";
  return undefined;
}

export interface Assembly {
  readonly mailboxId: string;
  readonly messageId: string;
  readonly from: Person;
  readonly replyTo?: readonly Person[] | null;
  readonly quote: Quote | undefined;
}

/** The message as the server gets it: both versions, the person's part first. */
export function assemble(draft: LocalDraft, { mailboxId, messageId, from, replyTo, quote }: Assembly): DraftSpec & { readonly messageId: string } {
  const { signature } = draft;
  const html = [
    toHtml(draft.body),
    signature === undefined ? "" : `<div><br></div><div>${signature.html}</div>`,
    quote === undefined ? "" : `<div><br></div>${quote.html}`,
  ].join("");
  const text = [toText(draft.body), signature?.text, quote?.text].filter((part) => part !== undefined).join("\n\n");
  return {
    messageId,
    mailboxId,
    from: [from],
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    ...(replyTo == null || replyTo.length === 0 ? {} : { replyTo }),
    subject: draft.subject,
    text,
    html,
    attachments: draft.files.flatMap(({ blobId, name, type, size, cid }) =>
      blobId === undefined ? [] : [{ blobId, name, type, size, ...(cid === undefined ? {} : { cid }) }],
    ),
    ...(draft.inReplyTo === undefined ? {} : { inReplyTo: draft.inReplyTo }),
    ...(draft.references === undefined ? {} : { references: draft.references }),
  };
}

/** A signature that is only text, as HTML too. */
export const signatureOf = (text: string, html = ""): SignatureText | undefined =>
  text.trim() === "" && html.trim() === ""
    ? undefined
    : { text, html: html.trim() === "" || html === text ? textToHtml(text) : html };

/**
 * A subject has one line. The boxes of a phone take pasted text with several,
 * and a line break has no place in a header.
 */
// eslint-disable-next-line no-control-regex -- control characters are what has to go.
export const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");

/** What was stored, or undefined for something this build cannot read. */
export function readDraft(raw: unknown): LocalDraft | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const draft = raw as LocalDraft;
  const { version, id, account, files, edits } = draft as { readonly [K in keyof LocalDraft]?: unknown };
  if (version !== 1 || typeof id !== "string" || typeof account !== "object" || account === null) return undefined;
  if (!Array.isArray(files) || typeof edits !== "number") return undefined;
  if (RECIPIENT_FIELDS.some((field) => !Array.isArray(draft[field]))) return undefined;
  const { refile, ...rest } = draft;
  return {
    ...rest,
    // Of an earlier build it was only an id, and nobody can tell whose it is now.
    ...(typeof refile === "object" ? { refile } : {}),
    typed: { ...draft.typed },
    body: readRichText(draft.body),
  };
}

