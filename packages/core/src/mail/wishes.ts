/**
 * What triage does, as wishes: which messages, and how they have to end up.
 *
 * A phone loses answers every day. Whoever asked does not know then whether it was
 * done, and the only way on is to ask again, so asking twice for a wish has to give
 * what asking once gives. A wish names the messages the person saw and never "the
 * conversation": an answer that arrives meanwhile is not archived with the others.
 *
 * This says what a verb means and asks a server for it. When to ask again, and what
 * is on the screen until then, is of whoever uses it.
 */

import { CAP_CORE, CAP_MAIL, type JmapClient, type JmapInvocation } from "../api/jmap";
import { applyPatch } from "./actions";
import { isMethodError, MailApiError } from "./api";
import { hasKeyword } from "./labels";
import { fetchSnoozes, setThreadsMuted, snoozeMessages, unsnoozeMessages } from "./triage";
import { isFlagged, isSeen, KEYWORD_FLAGGED, KEYWORD_SEEN, type Email, type Mailbox, type MailboxRole } from "./types";
import { destroyMessages, readSetResponse, setKeywords, type SetError } from "./write";

export type Wish =
  /** `false` takes the keyword away. */
  | { readonly kind: "keywords"; readonly ids: readonly string[]; readonly set: Readonly<Record<string, boolean>> }
  /** What is not in `from` any more, and not in `to`, somebody else moved: it stays there. */
  | { readonly kind: "move"; readonly ids: readonly string[]; readonly from: string; readonly to: string }
  | { readonly kind: "snooze"; readonly ids: readonly string[]; readonly from: string; readonly until: string }
  /**
   * Back from Snoozed now, on top of the folder it came from. It gets another id.
   * Asked for once only too: the server writes the new one and then takes the old
   * one away, and between the two, asking again writes another.
   */
  | { readonly kind: "wake"; readonly ids: readonly string[] }
  | { readonly kind: "mute"; readonly threadIds: readonly string[]; readonly muted: boolean }
  /** For good, and asked for once only. */
  | { readonly kind: "erase"; readonly ids: readonly string[] };

export type Verb =
  | { readonly kind: "archive" | "delete" | "spam" | "notSpam" }
  | { readonly kind: "markRead" | "markUnread" | "star" | "unstar" | "mute" | "unmute" | "wake" }
  | { readonly kind: "move"; readonly to: string }
  | { readonly kind: "label"; readonly set: Readonly<Record<string, boolean>> }
  | { readonly kind: "snooze"; readonly until: string };

export interface Conversation {
  readonly threadId: string;
  /** Oldest first. */
  readonly messages: readonly Email[];
  /** The one that stands for it on the list. */
  readonly latest: Email;
}

export interface Folders {
  readonly mailboxes: readonly Mailbox[];
  /** The folder on the screen. Undefined in a search, a label or All mail. */
  readonly shown?: string | undefined;
  /** Snoozed, that has no role. Undefined until the server makes it. */
  readonly snoozed?: string | undefined;
}

const roleId = ({ mailboxes }: Folders, role: MailboxRole): string | undefined =>
  mailboxes.find((mailbox) => mailbox.role === role)?.id;

const isIn = (email: Pick<Email, "mailboxIds">, mailboxId: string): boolean => email.mailboxIds?.[mailboxId] === true;

/** Where nothing is taken from unless the person is looking at it. */
const APART: ReadonlySet<string | null> = new Set(["sent", "drafts", "trash", "junk"]);

/**
 * The messages that leave, by the folder they leave. On a folder's list, those that
 * are in it: one's own answers stay in Sent. On a list of no folder, those that
 * were received, and only if there is none, the one the row stands for.
 */
function leaving(conversation: Conversation, folders: Folders, to: string | undefined): ReadonlyMap<string, readonly string[]> {
  const { mailboxes, shown } = folders;
  const out = new Map<string, string[]>();
  const add = (email: Email, folder: string | undefined): void => {
    if (folder === undefined || folder === to) return;
    out.set(folder, [...(out.get(folder) ?? []), email.id]);
  };
  if (shown !== undefined) {
    for (const email of conversation.messages) if (isIn(email, shown)) add(email, shown);
    return out;
  }
  const received = mailboxes.filter(({ role }) => !APART.has(role));
  for (const email of conversation.messages) add(email, received.find(({ id }) => isIn(email, id))?.id);
  if (out.size === 0) add(conversation.latest, mailboxes.find(({ id }) => isIn(conversation.latest, id))?.id);
  return out;
}

/** Of a search, a label or All mail, archiving takes only what is in the Inbox. */
function toArchive(conversation: Conversation, folders: Folders): ReadonlyMap<string, readonly string[]> {
  if (folders.shown !== undefined) return leaving(conversation, folders, roleId(folders, "archive"));
  const inbox = roleId(folders, "inbox");
  const ids = inbox === undefined ? [] : conversation.messages.filter((email) => isIn(email, inbox)).map(({ id }) => id);
  return new Map(inbox === undefined || ids.length === 0 ? [] : [[inbox, ids]]);
}

/** What a verb means for a conversation. Empty: nothing, here. */
export function wishesFor(verb: Verb, conversation: Conversation, folders: Folders): readonly Wish[] {
  const { messages, latest, threadId } = conversation;
  const moves = (from: ReadonlyMap<string, readonly string[]>, to: string | undefined): readonly Wish[] =>
    to === undefined ? [] : [...from].map(([folder, ids]) => ({ kind: "move", ids, from: folder, to }));
  const to = (mailboxId: string | undefined): readonly Wish[] => moves(leaving(conversation, folders, mailboxId), mailboxId);
  const keywords = (emails: readonly Email[], set: Readonly<Record<string, boolean>>): readonly Wish[] =>
    emails.length === 0 ? [] : [{ kind: "keywords", ids: emails.map(({ id }) => id), set }];

  switch (verb.kind) {
    case "archive":
      return moves(toArchive(conversation, folders), roleId(folders, "archive"));
    case "delete": {
      const trash = roleId(folders, "trash");
      if (trash === undefined || folders.shown !== trash) return to(trash);
      const ids = messages.filter((email) => isIn(email, trash)).map(({ id }) => id);
      return ids.length === 0 ? [] : [{ kind: "erase", ids }];
    }
    case "spam": {
      // The filter of the server learns from it. Of what one sent it would learn against oneself.
      const own = [roleId(folders, "sent"), roleId(folders, "drafts")];
      const junk = roleId(folders, "junk");
      return moves(new Map([...leaving(conversation, folders, junk)].filter(([folder]) => !own.includes(folder))), junk);
    }
    case "notSpam": {
      const junk = roleId(folders, "junk");
      const ids = junk === undefined ? [] : messages.filter((email) => isIn(email, junk)).map(({ id }) => id);
      return junk === undefined || ids.length === 0 ? [] : moves(new Map([[junk, ids]]), roleId(folders, "inbox"));
    }
    case "move":
      return to(verb.to);
    case "markRead":
      return keywords(messages.filter((email) => !isSeen(email)), { [KEYWORD_SEEN]: true });
    case "markUnread":
      return keywords([latest], { [KEYWORD_SEEN]: false });
    case "star":
      return keywords([latest], { [KEYWORD_FLAGGED]: true });
    case "unstar":
      return keywords(messages.filter(isFlagged), { [KEYWORD_FLAGGED]: false });
    case "label":
      return Object.entries(verb.set).flatMap(([keyword, value]) =>
        keywords(messages.filter((email) => hasKeyword(email.keywords, keyword) !== value), { [keyword]: value }),
      );
    case "mute":
    case "unmute": {
      const mute: Wish = { kind: "mute", threadIds: [threadId], muted: verb.kind === "mute" };
      if (verb.kind === "unmute") return [mute];
      // It is out of the Inbox from now on, and that goes for what is in it.
      const inbox = roleId(folders, "inbox");
      const away = folders.shown === undefined || folders.shown === inbox ? moves(toArchive(conversation, folders), roleId(folders, "archive")) : [];
      return [mute, ...away];
    }
    case "snooze":
      // Out of Spam teaches the filter that it is not spam, and what is in Trash is on its way out.
      return [...leaving(conversation, folders, undefined)]
        .filter(([folder]) => folder !== roleId(folders, "junk") && folder !== roleId(folders, "trash"))
        .map(([from, ids]) => ({ kind: "snooze", ids, from, until: verb.until }));
    case "wake": {
      const { snoozed } = folders;
      const ids = snoozed === undefined ? [] : messages.filter((email) => isIn(email, snoozed)).map(({ id }) => id);
      return ids.length === 0 ? [] : [{ kind: "wake", ids }];
    }
  }
}

/** To Trash with one message, wherever it is, or for good if that is Trash. The rest of its conversation stays. */
export function deletionOf(email: Email, folders: Folders): readonly Wish[] {
  const shown = folders.mailboxes.find(({ id }) => isIn(email, id))?.id;
  const alone: Conversation = { threadId: email.threadId ?? email.id, messages: [email], latest: email };
  return shown === undefined ? [] : wishesFor({ kind: "delete" }, alone, { ...folders, shown });
}

/** The same wish about several conversations is one request, not many. */
export function gathered(wishes: readonly Wish[]): readonly Wish[] {
  const out = new Map<string, Wish>();
  for (const wish of wishes) {
    const { kind, names, rest } =
      wish.kind === "mute"
        ? { kind: wish.kind, names: wish.threadIds, rest: { ...wish, threadIds: undefined } }
        : { kind: wish.kind, names: wish.ids, rest: { ...wish, ids: undefined } };
    const key = JSON.stringify(rest);
    const before = out.get(key);
    if (before === undefined) out.set(key, wish);
    else if (before.kind === "mute") out.set(key, { ...before, threadIds: [...new Set([...before.threadIds, ...names])] });
    else if (before.kind === kind) out.set(key, { ...before, ids: [...new Set([...before.ids, ...names])] });
  }
  return [...out.values()];
}

/** These wishes, but not about those: messages, or the conversations of a mute. */
export function withoutNames(wishes: readonly Wish[], names: ReadonlySet<string>): readonly Wish[] {
  const others = (all: readonly string[]): readonly string[] => all.filter((name) => !names.has(name));
  return wishes
    .map((wish): Wish => (wish.kind === "mute" ? { ...wish, threadIds: others(wish.threadIds) } : { ...wish, ids: others(wish.ids) }))
    .filter((wish) => (wish.kind === "mute" ? wish.threadIds : wish.ids).length > 0);
}

/** The message as it is once the wish was done. Muting does not show on a message. */
export function withWish(email: Email, wish: Wish, snoozed?: string): Email {
  if (wish.kind === "mute" || !wish.ids.includes(email.id)) return email;
  switch (wish.kind) {
    case "keywords":
      return applyPatch(email, { keywords: wish.set });
    case "move":
      return isIn(email, wish.from) ? { ...email, mailboxIds: { [wish.to]: true } } : email;
    case "snooze":
      return isIn(email, wish.from) ? { ...email, mailboxIds: snoozed === undefined ? {} : { [snoozed]: true } } : email;
    case "wake":
    case "erase":
      return { ...email, mailboxIds: {} };
  }
}

/**
 * The wishes that put everything back, from how each message was before. Undefined
 * for what has no way back.
 *
 * A snooze is undone by moving the message back, and not by waking it: woken, it
 * would be a new message on top of the list. The server forgets the hour by itself
 * when it finds nothing in Snoozed. `hours` are the ones that what was snoozed had
 * before it got another, by message.
 */
export function inverseOf(
  wishes: readonly Wish[],
  before: readonly Email[],
  snoozed: string | undefined,
  hours: Readonly<Record<string, string>> = {},
): readonly Wish[] | undefined {
  const out: Wish[] = [];
  const known = new Map(before.map((email) => [email.id, email]));
  for (const wish of wishes) {
    switch (wish.kind) {
      case "keywords":
        for (const [keyword, value] of Object.entries(wish.set)) {
          const ids = wish.ids.filter((id) => hasKeyword(known.get(id)?.keywords, keyword) !== value);
          if (ids.length > 0) out.push({ kind: "keywords", ids, set: { [keyword]: !value } });
        }
        break;
      case "move":
        out.push({ kind: "move", ids: wish.ids, from: wish.to, to: wish.from });
        break;
      case "snooze":
        if (wish.from === snoozed) {
          for (const id of wish.ids) {
            const until = hours[id];
            if (until === undefined) return undefined;
            out.push({ ...wish, ids: [id], until });
          }
          break;
        }
        out.push(snoozed === undefined ? { kind: "wake", ids: wish.ids } : { kind: "move", ids: wish.ids, from: snoozed, to: wish.from });
        break;
      case "mute":
        out.push({ ...wish, muted: !wish.muted });
        break;
      case "wake":
      case "erase":
        return undefined;
    }
  }
  return gathered(out);
}

/** How a wish ended for the messages it did not reach. */
export interface Outcome {
  readonly refused: Readonly<Record<string, SetError>>;
  /** Another device moved them meanwhile, and there they stay. */
  readonly elsewhere: readonly string[];
  /** They are not anywhere any more. */
  readonly gone: readonly string[];
}

/** Refused because what is not there is the folder, and not the messages. */
export const isFolderGone = ({ refused }: Pick<Outcome, "refused">): boolean => Object.values(refused).some(({ type }) => type === "notFound");

export const isRepeatable = ({ kind }: Wish): boolean => kind !== "erase" && kind !== "wake";

/** What one request names at most. Servers must take 500 (RFC 8620 §2 suggests no less). */
const MOST = 250;

/**
 * Asks a server for a wish. A rejection means that nobody knows, and then it can be
 * asked for again, if {@link isRepeatable}, with `again`.
 */
export async function carryOut(client: JmapClient, accountId: string, wish: Wish, options: { readonly again?: boolean } = {}): Promise<Outcome> {
  const refused: Record<string, SetError> = {};
  const elsewhere: string[] = [];
  const gone: string[] = [];
  const names = wish.kind === "mute" ? wish.threadIds : wish.ids;
  for (let at = 0; at < names.length; at += MOST) {
    const part = await carryOutPart(client, accountId, wish, names.slice(at, at + MOST), options.again === true);
    Object.assign(refused, part.refused);
    elsewhere.push(...part.elsewhere);
    gone.push(...part.gone);
  }
  return { refused, elsewhere, gone };
}

async function carryOutPart(client: JmapClient, accountId: string, wish: Wish, names: readonly string[], again: boolean): Promise<Outcome> {
  switch (wish.kind) {
    case "keywords":
      return outcomeOf((await setKeywords(client, accountId, names, wish.set)).failed);
    case "move":
      return move(client, accountId, names, wish);
    case "snooze":
      return snooze(client, accountId, names, wish, again);
    case "wake":
      return outcomeOf((await unsnoozeMessages(client, accountId, names)).failed);
    case "mute":
      {
      const outcome = outcomeOf(byName((await setThreadsMuted(client, accountId, names, wish.muted)).failed, names, "m"));
      // What is not muted is as it was wanted.
      return wish.muted ? outcome : { ...outcome, gone: [] };
    }
    case "erase":
      return outcomeOf((await destroyMessages(client, accountId, names)).failed);
  }
}

/** Of what names no folder: there, "not found" is the message. */
const outcomeOf = (failed: Readonly<Record<string, SetError>>): Outcome => ({
  refused: Object.fromEntries(Object.entries(failed).filter(([, { type }]) => type !== "notFound")),
  elsewhere: [],
  gone: Object.keys(failed).filter((id) => failed[id]?.type === "notFound"),
});

/** A create is refused by the name it had in the request: its place in the list. */
const byName = (failed: Readonly<Record<string, SetError>>, names: readonly string[], prefix: string): Record<string, SetError> =>
  Object.fromEntries(Object.entries(failed).map(([key, error]) => [key.startsWith(prefix) ? (names[Number(key.slice(prefix.length))] ?? key) : key, error]));

const MAIL_CAPS = [CAP_CORE, CAP_MAIL];

function answerOf(responses: readonly JmapInvocation[], id: string): Record<string, unknown> {
  for (const [name, args, clientId] of responses) {
    if (clientId !== id) continue;
    if (name !== "error") return args;
    const error = isMethodError(args) ? args : undefined;
    throw new MailApiError(error?.description ?? `JMAP method error: ${error?.type ?? "unknown"}`, error);
  }
  throw new MailApiError(`no response for call "${id}"`);
}

/**
 * Out of one folder and into another, in one step. Of a message that is in a third
 * one the server would make a message in two, and refuses.
 */
async function move(client: JmapClient, accountId: string, ids: readonly string[], { from, to }: { readonly from: string; readonly to: string }): Promise<Outcome> {
  const patch = { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true };
  const { methodResponses } = await client.call(
    [["Email/set", { accountId, update: Object.fromEntries(ids.map((id) => [id, patch])) }, "s"]],
    MAIL_CAPS,
  );
  const { failed } = readSetResponse(answerOf(methodResponses, "s"));
  const unsure = Object.keys(failed);
  if (unsure.length === 0) return outcomeOf(failed);
  // Why is only in words, and "not found" is the message or the folder it had to go
  // to. Where they are says it better.
  const list = await placesOf(client, accountId, unsure);
  const elsewhere: string[] = [];
  const still: Record<string, SetError> = {};
  for (const email of list) {
    const error = failed[email.id];
    if (isIn(email, from) && error !== undefined) still[email.id] = error;
    else if (!isIn(email, to)) elsewhere.push(email.id);
  }
  const there = new Set(list.map(({ id }) => id));
  return { refused: still, elsewhere, gone: unsure.filter((id) => !there.has(id)) };
}

async function placesOf(client: JmapClient, accountId: string, ids: readonly string[]): Promise<readonly Pick<Email, "id" | "mailboxIds">[]> {
  const found = await client.call([["Email/get", { accountId, ids, properties: ["id", "mailboxIds"] }, "g"]], MAIL_CAPS);
  return (answerOf(found.methodResponses, "g").list ?? []) as readonly Email[];
}

/**
 * Told twice, a server may answer that it is snoozed already as if it were an error.
 * And it may take one without keeping its hour: it woke in that same moment, or it has
 * the Message-ID of another one. So what counts is the list of what is snoozed.
 *
 * It takes a message from wherever it is, so where they are is asked for before: a wish may
 * be of days ago, and what somebody moved since stays there, as with any other move.
 */
async function snooze(client: JmapClient, accountId: string, ids: readonly string[], { from, until }: { readonly from: string; readonly until: string }, again: boolean): Promise<Outcome> {
  const done = async (): Promise<ReadonlySet<string>> => {
    const moment = Date.parse(until);
    return new Set((await fetchSnoozes(client, accountId)).filter((one) => Date.parse(one.until) === moment).map(({ id }) => id));
  };
  let left = ids;
  if (again) {
    const there = await done();
    left = ids.filter((id) => !there.has(id));
  }
  if (left.length === 0) return outcomeOf({});
  const places = new Map((await placesOf(client, accountId, left)).map((email) => [email.id, isIn(email, from)]));
  const missed = { elsewhere: left.filter((id) => places.get(id) === false), gone: left.filter((id) => !places.has(id)) };
  left = left.filter((id) => places.get(id) === true);
  if (left.length === 0) return { refused: {}, ...missed };
  const { gone, refused } = outcomeOf(byName((await snoozeMessages(client, accountId, left, until)).failed, left, "s"));
  const there = await done();
  const missing = left.filter((id) => !there.has(id) && !gone.includes(id));
  return { refused: Object.fromEntries(missing.map((id) => [id, refused[id] ?? { type: "notSnoozed" }])), elsewhere: missed.elsewhere, gone: [...missed.gone, ...gone] };
}
