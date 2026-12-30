import type { MobileFormatKey } from "@muu/core/i18n/mobileStrings";
import type { Verb } from "@muu/core/mail/wishes";

import type { Translator } from "../i18n/useStrings";
import type { Swipe } from "../settings/phoneSettings";
import type { Action, Failure, MailState, MailStore, PlainVerb, UndoOffer } from "../state/mailStore";
import { isRowStarred, isRowUnread, type Row } from "../state/rows";
import { canArchive } from "../state/view";
import type { Colors } from "../theme/tokens";
import type { IconName } from "../ui/iconPaths";
import { formatMailbox } from "./labels";

/** What somebody can ask for from a row, the bar of the selected ones or the reader. The last three have to say more. */
export type RowVerb = PlainVerb | "move" | "labels" | "snooze";

type PlainKey = Parameters<Translator["t"]>[0];

/** How each one is called and looks. The colour is the one behind a row that a finger moves. */
export const VERBS: Readonly<Record<RowVerb, { readonly icon: IconName; readonly label: PlainKey; readonly color: keyof Colors }>> = {
  archive: { icon: "archive", label: "action.archive", color: "archive" },
  delete: { icon: "delete", label: "phone.delete", color: "remove" },
  spam: { icon: "report", label: "action.spam", color: "remove" },
  notSpam: { icon: "inbox", label: "action.notSpam", color: "other" },
  markRead: { icon: "mark_email_read", label: "action.markRead", color: "other" },
  markUnread: { icon: "mark_email_unread", label: "action.markUnread", color: "other" },
  star: { icon: "star", label: "action.flag", color: "later" },
  unstar: { icon: "star_fill", label: "action.unflag", color: "later" },
  mute: { icon: "notifications_off", label: "mute.action", color: "later" },
  unmute: { icon: "notifications", label: "mute.unmute", color: "later" },
  wake: { icon: "inbox", label: "snooze.unsnooze", color: "other" },
  move: { icon: "drive_file_move", label: "action.move", color: "other" },
  labels: { icon: "label", label: "label.plural", color: "other" },
  snooze: { icon: "schedule", label: "snooze.action", color: "later" },
};

const SHORT: Partial<Record<RowVerb, PlainKey>> = { markRead: "phone.swipe.markRead", markUnread: "phone.swipe.markUnread", unmute: "phone.swipe.unmute" };

/** What is read behind a row while the finger moves it: the row covers the end of a long one. */
export const swipeLabel = (verb: RowVerb): PlainKey => SHORT[verb] ?? VERBS[verb].label;

/** The verbs that mean something for these, in the order they are offered. For several, one decision for all of them. */
export function verbsFor(store: MailStore, rows: readonly Row[]): readonly RowVerb[] {
  const { view, mail } = store.getState();
  const accounts = new Set(rows.map(({ account }) => account));
  const [first] = accounts;
  const known = first === undefined ? undefined : mail[first];
  if (known === undefined) return [];
  const some = (verb: Action): boolean => rows.some((row) => store.can(verb, row));
  const triage = [...accounts].every((key) => mail[key]?.triage === true);
  const out: RowVerb[] = [];
  if (canArchive(view, known.mailboxes) && some("archive")) out.push("archive");
  if (some("delete")) out.push("delete");
  out.push(rows.some(isRowUnread) ? "markRead" : "markUnread");
  out.push(rows.every(isRowStarred) ? "unstar" : "star");
  if (triage) {
    if (some("wake")) out.push("wake");
    if (some({ kind: "snooze", until: "" })) out.push("snooze");
  }
  // The folders and the labels are of one account.
  if (accounts.size === 1) out.push("move", "labels");
  if (triage) out.push(rows.every((row) => store.isMuted(row)) ? "unmute" : "mute");
  if (some("notSpam")) out.push("notSpam");
  else if (some("spam")) out.push("spam");
  return out;
}

/** {@link verbsFor} one row, asked once for each. Good while the view and the mail are these. */
export function rememberedVerbs(store: MailStore, _view: MailState["view"], _mail: MailState["mail"]): (row: Row) => readonly RowVerb[] {
  const known = new WeakMap<Row, readonly RowVerb[]>();
  return (row) => {
    const verbs = known.get(row) ?? verbsFor(store, [row]);
    known.set(row, verbs);
    return verbs;
  };
}

/** What a gesture does to a row, or undefined: then the row does not move. */
export function verbOfSwipe(swipe: Swipe, verbs: readonly RowVerb[]): RowVerb | undefined {
  const wanted: readonly RowVerb[] = swipe === "read" ? ["markRead", "markUnread"] : swipe === "mute" ? ["mute", "unmute"] : swipe === "none" ? [] : [swipe];
  return wanted.find((verb) => verbs.includes(verb));
}

const BY_CONVERSATION: Partial<Record<Verb["kind"], MobileFormatKey>> = {
  markRead: "phone.markedRead",
  markUnread: "phone.markedUnread",
  star: "phone.starred",
  unstar: "phone.unstarred",
  label: "phone.relabelled",
  mute: "phone.muted",
  unmute: "phone.unmuted",
};
const BY_MESSAGE: Partial<Record<Verb["kind"], MobileFormatKey>> = {
  archive: "phone.archived",
  delete: "phone.trashed",
  spam: "phone.spammed",
  notSpam: "phone.unspammed",
  wake: "phone.woken",
};

/** "3 mensajes a la Papelera": what was done, and to how many. */
export function whatWasDone(offer: UndoOffer, strings: Translator): string {
  const { verb, messages, conversations, reversible, folder } = offer;
  const { region } = strings;
  // Only counts are left to say here.
  const format = strings.format as (key: MobileFormatKey, count: number) => string;
  if (verb.kind === "move") return strings.format("phone.moved", messages, folder === undefined ? "" : formatMailbox(folder, strings));
  if (verb.kind === "snooze") return strings.format("phone.snoozed", messages, formatWake(verb.until, region));
  // From Trash there is no way back.
  if (verb.kind === "delete" && !reversible) return format("phone.erased", messages);
  const byMessage = BY_MESSAGE[verb.kind];
  if (byMessage !== undefined) return format(byMessage, messages);
  const key = BY_CONVERSATION[verb.kind];
  return key === undefined ? "" : format(key, conversations);
}

/** What did not go well, and what the person can count on. */
export function whatFailed({ kind, undoing, done, refused, readAgain }: Failure, { t, format }: Translator): string {
  switch (kind) {
    case "unknown":
      return t(`phone.${undoing ? "undo." : ""}unknown${readAgain ? "" : "Offline"}`);
    case "folderGone":
      return t(undoing ? "phone.undo.folderGone" : "phone.folderGone");
    case "partly":
      return format("action.partialFailure", done, refused);
    case "refused":
      return t(undoing ? "action.undoFailed" : "action.failedTitle");
  }
}

/** "18:00" today, "vie 8:00" this week, and with its date after that. */
export function formatWake(until: string | Date, region: string, now = new Date()): string {
  const at = new Date(until);
  const days = (new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000;
  const day = days < 1 ? {} : days < 7 ? ({ weekday: "short" } as const) : ({ day: "numeric", month: "short" } as const);
  return new Intl.DateTimeFormat(region, { ...day, hour: "numeric", minute: "2-digit" }).format(at);
}
