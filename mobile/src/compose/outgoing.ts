import { allRecipients, isEmptyDraft, type LocalDraft, type Person } from "./draft";
import type { Writing, WritingState } from "./writing";

/** What to say of a message that is on its way, or should be. */
export type Outgoing =
  /** Its files are going up, or its turn is about to come. */
  | { readonly kind: "uploading"; readonly draft: LocalDraft }
  /** Nothing of it left the phone. */
  | { readonly kind: "waiting"; readonly draft: LocalDraft }
  /** A request was made and its answer did not come. */
  | { readonly kind: "checking"; readonly draft: LocalDraft }
  /** The server has it, and has not handed it over long after it could. */
  | { readonly kind: "slow"; readonly draft: LocalDraft }
  | { readonly kind: "refused"; readonly draft: LocalDraft; readonly code: string; readonly detail: string | undefined }
  /** It was to go out, and does not: see {@link LocalDraft.cameBack}. */
  | { readonly kind: "cameBack"; readonly draft: LocalDraft; readonly why: NonNullable<LocalDraft["cameBack"]> }
  /** Being written when the app was closed. */
  | { readonly kind: "unfinished"; readonly draft: LocalDraft };

const SLOW_MS = 60_000;

/**
 * What the list says above the mail. Never "sent": that is only said when the
 * server says so. What goes as it should is not here, but in the bar with Undo.
 */
export function outgoingOf(state: WritingState, now: number): readonly Outgoing[] {
  const out: Outgoing[] = [];
  for (const draft of state.drafts.values()) {
    const { sending, id } = draft;
    if (draft.discarded === true || state.open.has(id)) continue;
    const waiting = state.waiting.has(id);
    switch (sending?.stage) {
      case undefined:
        if (draft.cameBack !== undefined) out.push({ kind: "cameBack", draft, why: draft.cameBack });
        else if (!isEmptyDraft(draft) && (draft.onScreen === true || draft.saved?.edits !== draft.edits)) out.push({ kind: "unfinished", draft });
        break;
      case "gone":
        break;
      case "refused":
        out.push({ kind: "refused", draft, code: sending.code, detail: sending.detail });
        break;
      case "queued":
        if (waiting) out.push({ kind: "waiting", draft });
        else if (draft.files.some(({ blobId }) => blobId === undefined)) out.push({ kind: "uploading", draft });
        break;
      case "creating":
        // A draft at most: it certainly was not sent.
        if (waiting) out.push({ kind: "waiting", draft });
        break;
      case "submitting":
        if (waiting) out.push({ kind: "checking", draft });
        break;
      case "submitted":
        if (sending.sendAt === undefined && now - draft.updatedAt > SLOW_MS) out.push({ kind: "slow", draft });
        break;
    }
  }
  return out;
}

/** How many messages of a sign-in are only on this phone: taking the account off it loses them. */
export const onlyHere = ({ drafts }: WritingState, signInId: string): number =>
  [...drafts.values()].filter(({ account, sending, saved, edits, discarded, ...draft }) => {
    if (account.signInId !== signInId || discarded === true) return false;
    if (sending !== undefined && sending.stage !== "refused") return sending.stage !== "submitted" && sending.stage !== "gone";
    return saved?.edits !== edits && !isEmptyDraft({ ...draft, account, edits });
  }).length;

/**
 * Calls a message back, and does `then` when it really is. That it was too late is
 * said by the bar at the bottom, wherever the person is by then.
 */
export function takeBack(writing: Writing, id: string, then: () => void): void {
  // The same message may have been called back before: that answer is not this one.
  const before = writing.getState().event?.count ?? 0;
  const stop = writing.subscribe(() => {
    const { event } = writing.getState();
    if (event === undefined || event.count <= before || event.id !== id) return;
    stop();
    if (event.kind === "back") then();
  });
  writing.undo(id);
}

const REASONS = [
  "readOnly", "files", "changedElsewhere", "unknownFate", "clock", "notDelivered", "tooManyRecipients", "invalidRecipients", "tooLarge", "blobNotFound", "overQuota",
] as const;
type Reason = (typeof REASONS)[number];

/** The words of a refusal. A code this build does not know is said as such, and never as a success. */
export const reasonKey = (code: string): `phone.out.why.${Reason | "other"}` =>
  code === "forbidden" ? "phone.out.why.readOnly" : `phone.out.why.${REASONS.find((one) => one === code) ?? "other"}`;

/** Who it is for, few enough to be read in a line. */
export function namesOf(draft: LocalDraft): readonly string[] {
  const name = ({ name: full, email }: Person): string => (full === null || full.trim() === "" || full.includes("@") ? email : (full.trim().split(/\s+/)[0] ?? email));
  const people = allRecipients(draft).map(name);
  return people.length > 3 ? [...people.slice(0, 2), `+${people.length - 2}`] : people;
}
