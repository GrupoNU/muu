import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, SESSION_ENDPOINT, VENDOR_NS } from "@muu/core/api/jmap";
import { decodePointerToken } from "@muu/core/mail/labels";
import { CAP_PREFS, DEFAULT_PREFS, parsePrefs, type Prefs } from "@muu/core/mail/prefs";
import { CAP_TRIAGE } from "@muu/core/mail/triage";
import type { Email, EmailBodyPart, Mailbox, MailboxRole } from "@muu/core/mail/types";

import { FileBody } from "../compose/fileBody";
import { demoPart } from "./parts";

/**
 * A JMAP server in memory, for the demonstration mode and the tests.
 *
 * It sits UNDER the real client of @muu/core, as its `fetchImpl`: requests are
 * built, batched, back-referenced and parsed by the code that will talk to a
 * real server, and nothing above the transport knows the difference. It
 * answers the methods the app calls and refuses the rest with the errors the
 * protocol defines, so that a screen relying on something it does not
 * implement fails in development and not in front of a real mailbox.
 */

export interface DemoMailbox {
  readonly id: string;
  readonly name: string;
  readonly role: MailboxRole | null;
}

/** A stored message: in one mailbox, as in this server and in Dovecot. */
export type DemoEmail = Email & { readonly threadId: string; readonly receivedAt: string };

export interface DemoSubmission {
  readonly id: string;
  readonly emailId: string;
  readonly sendAt: string;
  readonly scheduled?: boolean;
  /** Of the email, that may be gone by the time somebody asks. */
  readonly messageId?: string;
  readonly canceled?: boolean;
  /** Not taken by the mail server, and why. */
  readonly refusal?: string;
}

export interface DemoAccount {
  readonly id: string;
  readonly address: string;
  readonly ownerName: string;
  readonly mailboxes: readonly DemoMailbox[];
  readonly emails: readonly DemoEmail[];
  readonly submissions: readonly DemoSubmission[];
  readonly prefs: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
}

export interface DemoServerData {
  readonly origin: string;
  readonly username: string;
  /** The document GET /branding answers. */
  readonly branding: Readonly<Record<string, unknown>>;
  readonly accounts: readonly DemoAccount[];
}

type Args = Record<string, unknown>;
type Invocation = readonly [string, Args, string];

class MethodFailure extends Error {
  constructor(
    readonly type: string,
    readonly description: string,
  ) {
    super(description);
  }
}

interface AccountState {
  info: DemoAccount;
  readonly emails: Map<string, DemoEmail>;
  prefs: Readonly<Record<string, unknown>>;
  version: number;
  submissions: readonly DemoSubmission[];
  /** Loose files, by blob id. */
  readonly uploads: Set<string>;
  /** When each snoozed message comes back, by its id. */
  readonly snoozes: Map<string, string>;
  readonly muted: Set<string>;
}

/** What the real server takes unless its operator says otherwise. */
const LIMITS = { upload: 50_000_000, attachments: 25_000_000 };
const SNOOZED = "Snoozed";
const UNDO_MS = 10_000;
/** Farther than this is a date, that keeps its draft until then. */
const DATED_MS = 30_000;

export class DemoServer {
  private readonly accounts = new Map<string, AccountState>();
  private made = 0;

  constructor(
    readonly data: DemoServerData,
    private readonly now: () => number = Date.now,
  ) {
    for (const info of data.accounts) {
      this.accounts.set(info.id, {
        info,
        emails: new Map(info.emails.map((email) => [email.id, email])),
        prefs: info.prefs,
        version: 1,
        submissions: info.submissions,
        uploads: new Set(),
        snoozes: new Map(),
        muted: new Set(),
      });
    }
  }

  /** How far its clock is from the one it was given. */
  ahead = 0;

  private clock(): number {
    return this.now() + this.ahead;
  }

  /** A day went by: loose files are gone. */
  forgetUploads(): void {
    for (const { uploads } of this.accounts.values()) uploads.clear();
  }

  /** The record of what was submitted is gone. What was sent, was sent. */
  forgetSubmissions(): void {
    for (const state of this.accounts.values()) state.submissions = [];
  }

  /** The transport: what a real server is reached through. */
  readonly fetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== this.data.origin) {
      return Promise.reject(new TypeError("no route to that host"));
    }
    const method = init?.method ?? "GET";
    let answer = json({ status: 404 }, 404);
    if (method === "GET" && url.pathname === SESSION_ENDPOINT) answer = json(this.session());
    if (method === "GET" && url.pathname === "/branding") answer = json(this.data.branding);
    if (method === "GET" && url.pathname.startsWith("/jmap/download/")) {
      const [, , , accountId = "", blobId = ""] = url.pathname.split("/").map(decodeURIComponent);
      const parts = [...(this.accounts.get(accountId)?.emails.values() ?? [])].flatMap(({ attachments = [] }) => attachments);
      answer = new Response(demoPart(url.searchParams.get("type") ?? "", parts.find((part) => part.blobId === blobId)?.size ?? 0));
    }
    if (method === "POST" && url.pathname.startsWith("/jmap/upload/")) {
      const state = this.accounts.get(decodeURIComponent(url.pathname.split("/")[3] ?? ""));
      const body: unknown = init?.body;
      const size = body instanceof FileBody ? body.file.size : 0;
      if (state !== undefined && size <= LIMITS.upload) {
        const blobId = `up${(this.made += 1)}`;
        state.uploads.add(blobId);
        if (body instanceof FileBody) body.file.onProgress(size);
        answer = json({ accountId: state.info.id, blobId, type: "application/octet-stream", size }, 201);
      } else if (state !== undefined) answer = json({ status: 413 }, 413);
    }
    if (method === "POST" && url.pathname === "/jmap/api") {
      const request = JSON.parse(init?.body as string) as { methodCalls: Invocation[] };
      answer = json(this.handle(request.methodCalls));
    }
    answer.headers.set("Date", new Date(this.clock()).toUTCString());
    return Promise.resolve(answer);
  };

  private session(): Args {
    const capabilities = {
      [CAP_CORE]: { maxSizeUpload: LIMITS.upload },
      [CAP_MAIL]: { maxSizeAttachmentsPerEmail: LIMITS.attachments },
      [CAP_SUBMISSION]: { maxDelayedSend: 30 * 24 * 60 * 60 },
      [CAP_PREFS]: {},
      [CAP_TRIAGE]: { snoozeMailboxName: SNOOZED },
      [`${VENDOR_NS}search`]: { filtersAlone: true },
    };
    const first = this.data.accounts[0]?.id;
    return {
      capabilities,
      accounts: Object.fromEntries(
        this.data.accounts.map((account) => [
          account.id,
          {
            name: account.address,
            isPersonal: account.address === this.data.username,
            isReadOnly: account.readOnly === true,
            accountCapabilities: capabilities,
          },
        ]),
      ),
      primaryAccounts: first === undefined ? {} : { [CAP_MAIL]: first, [CAP_CORE]: first },
      username: this.data.username,
      apiUrl: `${this.data.origin}/jmap/api`,
      downloadUrl: "",
      uploadUrl: "",
      eventSourceUrl: "",
      state: "demo",
    };
  }

  private handle(calls: readonly Invocation[]): Args {
    const responses: Invocation[] = [];
    for (const [name, rawArgs, id] of calls) {
      try {
        responses.push([name, this.dispatch(name, resolveReferences(rawArgs, responses)), id]);
      } catch (error) {
        if (!(error instanceof MethodFailure)) throw error;
        responses.push(["error", { type: error.type, description: error.description }, id]);
      }
    }
    return { methodResponses: responses, sessionState: "demo" };
  }

  private dispatch(name: string, args: Args): Args {
    if (name === "Core/echo") return args;
    const state = this.accounts.get(args.accountId as string);
    if (state === undefined) throw new MethodFailure("accountNotFound", "no such account");
    switch (name) {
      case "Mailbox/get":
        return found(state, args, mailboxesOf(state));
      case "Email/query":
        return queryEmails(state, args);
      case "SearchSnippet/get":
        return snippets(state, args);
      case "Email/get":
        return found(state, args, [...state.emails.values()]);
      case "Email/set":
        return this.setEmails(state, args);
      case "Thread/get":
        return found(state, args, threadsOf(state));
      case "Prefs/get":
        return found(state, args, [{ id: "singleton", ...state.prefs }]);
      case "Prefs/set": {
        const { singleton } = args.update as { readonly singleton: Args };
        // What the client would not read back as it wrote it is no value, or no preference.
        const wrong = Object.keys(singleton).filter(
          (key) => !(key in DEFAULT_PREFS) || JSON.stringify(parsePrefs(singleton)[key as keyof Prefs]) !== JSON.stringify(singleton[key]),
        );
        if (wrong.length > 0) return { accountId: state.info.id, notUpdated: { singleton: { type: "invalidProperties", properties: wrong } } };
        state.prefs = { ...state.prefs, ...singleton };
        return { accountId: state.info.id, updated: { singleton: null } };
      }
      case "Identity/get": {
        const { ownerName: name, address: email } = state.info;
        const identity = { id: "primary", name, email, textSignature: "", htmlSignature: "", replyTo: null, bcc: null };
        return found(state, args, [identity]);
      }
      case "EmailSubmission/query":
        return {
          accountId: state.info.id,
          queryState: String(state.version),
          ids: this.submissionsOf(state)
            .filter(({ undoStatus }) => undoStatus === "pending")
            .map(({ id }) => id),
          position: 0,
        };
      case "EmailSubmission/get":
        return { ...found(state, args, this.submissionsOf(state)), state: stateOf(state) };
      case "EmailSubmission/set":
        return this.setSubmissions(state, args);
      case "Snooze/get": {
        // The hour is kept until it comes. It counts while the message sleeps.
        const asleep = (id: string): boolean => state.emails.get(id)?.mailboxIds?.[snoozedOf(state)] === true;
        const records = [...state.snoozes].filter(([id]) => asleep(id)).map(([id, until]) => ({ id, until, originMailboxName: null }));
        return found(state, args, records);
      }
      case "Snooze/set":
        return this.setSnoozes(state, args);
      case "Mute/get":
        return found(state, args, [...state.muted].map((id) => ({ id, threadId: id })));
      case "Mute/set": {
        const threads = new Set([...state.emails.values()].map(({ threadId }) => threadId));
        const notCreated: Args = {};
        for (const [key, { threadId }] of Object.entries((args.create ?? {}) as Record<string, { readonly threadId: string }>)) {
          if (threads.has(threadId)) state.muted.add(threadId);
          else notCreated[key] = { type: "notFound" };
        }
        for (const id of (args.destroy ?? []) as readonly string[]) state.muted.delete(id);
        return { accountId: state.info.id, notCreated };
      }
      case "Mailbox/set": {
        const notDestroyed: Args = {};
        for (const id of (args.destroy ?? []) as readonly string[]) {
          if ([...state.emails.values()].some((email) => email.mailboxIds?.[id] === true)) notDestroyed[id] = { type: "mailboxHasEmail" };
          else state.info = { ...state.info, mailboxes: state.info.mailboxes.filter((mailbox) => mailbox.id !== id) };
        }
        return { accountId: state.info.id, notDestroyed };
      }
      default:
        throw new MethodFailure("unknownMethod", `the demonstration does not answer ${name}`);
    }
  }

  private submissionsOf(state: AccountState) {
    return state.submissions.map(({ id, emailId, messageId, sendAt, scheduled, canceled, refusal }) => {
      const undoStatus = canceled === true ? "canceled" : Date.parse(sendAt) > this.clock() ? "pending" : "final";
      const people = state.emails.get(emailId)?.to ?? [];
      const result = { delivered: refusal === undefined ? "unknown" : "no", smtpReply: refusal ?? "250 ok" };
      return {
        id,
        emailId,
        messageId,
        sendAt,
        scheduled: scheduled === true,
        undoStatus,
        failed: refusal !== undefined,
        deliveryStatus: undoStatus === "final" ? Object.fromEntries(people.map(({ email }) => [email, result])) : null,
      };
    });
  }

  /** Nobody gets it: there is nobody. The rest is as in the real one. */
  private setSubmissions(state: AccountState, args: Args): Args {
    if (state.info.readOnly === true) throw new MethodFailure("forbidden", "this mailbox is only for reading");
    const oldState = stateOf(state);
    if (args.ifInState !== undefined && args.ifInState !== oldState) {
      throw new MethodFailure("stateMismatch", "something was submitted since");
    }
    const created: Args = {};
    const notCreated: Args = {};
    const patches = (args.onSuccessUpdateEmail ?? {}) as Readonly<Record<string, Args>>;
    for (const [key, raw] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
      const email = state.emails.get(raw.emailId as string);
      if (email === undefined) {
        notCreated[key] = { type: "invalidProperties", properties: ["emailId"] };
        continue;
      }
      if ([...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])].length === 0) {
        notCreated[key] = { type: "noRecipients" };
        continue;
      }
      const messageId = email.messageId?.[0];
      const earlier = this.submissionsOf(state).find(
        (one) =>
          (one.emailId === email.id || (messageId !== undefined && one.messageId === messageId)) && one.undoStatus !== "canceled" && !one.failed,
      );
      if (earlier !== undefined) {
        notCreated[key] = { type: "alreadyExists", existingId: earlier.id };
        continue;
      }
      const asked = Date.parse((raw.sendAt as string | undefined) ?? "");
      const submission: DemoSubmission = {
        id: `sub${(this.made += 1)}`,
        emailId: email.id,
        ...(messageId === undefined ? {} : { messageId }),
        // A date that has passed is no date.
        sendAt: new Date(asked > this.clock() ? asked : this.clock() + UNDO_MS).toISOString(),
        scheduled: asked > this.clock() + DATED_MS,
      };
      state.submissions = [...state.submissions, submission];
      created[key] = { id: submission.id, undoStatus: "pending", sendAt: submission.sendAt };
      const patch = patches[`#${key}`];
      if (patch !== undefined && submission.scheduled !== true) state.emails.set(email.id, applyPatch(email, patch));
    }
    const updated: Record<string, null> = {};
    const notUpdated: Args = {};
    for (const id of Object.keys((args.update ?? {}))) {
      const status = this.submissionsOf(state).find((one) => one.id === id)?.undoStatus;
      if (status === undefined || status === "final") {
        notUpdated[id] = { type: status === undefined ? "notFound" : "cannotUnsend" };
        continue;
      }
      state.submissions = state.submissions.map((one) => (one.id === id ? { ...one, canceled: true } : one));
      updated[id] = null;
    }
    state.version += 1;
    return { accountId: state.info.id, oldState, newState: stateOf(state), created, notCreated, updated, notUpdated };
  }

  /** Nothing wakes by itself here: nobody stays that long. */
  private setSnoozes(state: AccountState, args: Args): Args {
    const folder = snoozedOf(state);
    const notCreated: Args = {};
    for (const [key, { emailId, until }] of Object.entries((args.create ?? {}) as Record<string, { readonly emailId: string; readonly until: string }>)) {
      const email = state.emails.get(emailId);
      const why =
        email === undefined ? "notFound" : Date.parse(until) <= this.clock() ? "invalidProperties" : (email.messageId?.length ?? 0) === 0 ? "forbidden" : undefined;
      if (email === undefined || why !== undefined) {
        notCreated[key] = { type: why };
        continue;
      }
      state.emails.set(emailId, { ...email, mailboxIds: { [folder]: true } });
      state.snoozes.set(emailId, until);
    }
    const notDestroyed: Args = {};
    for (const id of (args.destroy ?? []) as readonly string[]) {
      const email = state.emails.get(id);
      if (email?.mailboxIds?.[folder] !== true) {
        notDestroyed[id] = { type: "notFound" };
        continue;
      }
      // On top of the inbox, as if it had just arrived, and that makes it another message.
      this.made += 1;
      const woken = `woken${this.made}`;
      state.emails.delete(id);
      state.snoozes.delete(id);
      const inbox = state.info.mailboxes.find(({ role }) => role === "inbox")?.id ?? "";
      state.emails.set(woken, { ...email, id: woken, mailboxIds: { [inbox]: true }, receivedAt: new Date(this.clock()).toISOString() });
    }
    state.version += 1;
    return { accountId: state.info.id, notCreated, notDestroyed };
  }

  private createEmail(state: AccountState, raw: Args): DemoEmail | Args {
    const attachments = ((raw.attachments ?? []) as readonly Partial<EmailBodyPart>[]).map((part, index) => ({
      partId: `f${index}`,
      cid: null,
      ...part,
    }));
    const known = new Set([
      ...state.uploads,
      ...[...state.emails.values()].flatMap((email) => (email.attachments ?? []).map((part) => part.blobId)),
    ]);
    if (attachments.some(({ blobId }) => blobId == null || !known.has(blobId))) return { type: "blobNotFound" };
    this.made += 1;
    const id = `made${this.made}`;
    const values = (raw.bodyValues ?? {}) as Record<string, { value: string }>;
    const parents = [...((raw.references ?? []) as readonly string[])];
    const parent = [...state.emails.values()].find((email) => (email.messageId ?? []).some((one) => parents.includes(one)));
    return {
      ...raw,
      id,
      threadId: parent?.threadId ?? `t-${id}`,
      messageId: (raw.messageId) ?? [`${id}@demo`],
      receivedAt: new Date(this.now()).toISOString(),
      preview: (values.text?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
      hasAttachment: attachments.length > 0,
      attachments,
      textBody: ((raw.textBody ?? []) as Args[]).map((part) => ({ ...part, blobId: null, name: null, size: 0, cid: null })),
      htmlBody: ((raw.htmlBody ?? raw.textBody ?? []) as Args[]).map((part) => ({ ...part, blobId: null, name: null, size: 0, cid: null })),
    };
  }

  private setEmails(state: AccountState, args: Args): Args {
    const created: Args = {};
    const notCreated: Args = {};
    for (const [key, raw] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
      const email = this.createEmail(state, raw);
      if ("type" in email) {
        notCreated[key] = email;
        continue;
      }
      state.emails.set(email.id as string, email as DemoEmail);
      created[key] = { id: email.id, threadId: email.threadId };
    }
    return { ...setEmails(state, args), created, notCreated };
  }
}

const snoozedOf = ({ info }: AccountState): string => info.mailboxes.find(({ name, role }) => role === null && name === SNOOZED)?.id ?? "";

/** The state of the submissions, apart from the one of the mail. */
const stateOf = ({ submissions }: AccountState): string =>
  `${submissions.length}-${submissions.filter(({ canceled }) => canceled === true).length}`;

/** RFC 8620 §5.1, with `properties` honoured. */
function found(state: AccountState, args: Args, all: readonly { readonly id: string }[]): Args {
  const ids = args.ids as readonly string[] | null | undefined;
  const properties = args.properties as readonly string[] | null | undefined;
  const byId = new Map<string, Args>(all.map((item) => [item.id, item as unknown as Args]));
  const wanted = ids == null ? [...byId.keys()] : [...new Set(ids)];
  return {
    accountId: state.info.id,
    state: String(state.version),
    list: wanted.flatMap((id) => {
      const item = byId.get(id);
      if (item === undefined) return [];
      if (properties == null) return [item];
      return [Object.fromEntries(["id", ...properties].map((key) => [key, item[key] ?? null]))];
    }),
    notFound: wanted.filter((id) => !byId.has(id)),
  };
}

function queryEmails(state: AccountState, args: Args): Args {
  const matches = matcher(args.filter as Args | null | undefined);
  if (!isAnswerable(args.filter as Args | null | undefined)) throw new MethodFailure("unsupportedFilter", "this filter needs a folder or words");
  // As the server: a search leaves these out, unless it says where to look or is the view of a label.
  const asked = JSON.stringify(args.filter ?? null);
  const apart = state.info.mailboxes.filter(({ role }) => asked !== "null" && !asked.includes('"inMailbox') && (asked.includes('"text"') || !asked.includes('"hasKeyword":"$label:')) && (role === "junk" || role === "trash"));
  let emails = [...state.emails.values()]
    .filter((email) => matches(email) && !apart.some(({ id }) => email.mailboxIds?.[id] === true))
    .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : a.receivedAt > b.receivedAt ? -1 : 0));
  if (args.collapseThreads === true) {
    const seen = new Set<string>();
    emails = emails.filter(({ threadId }) => {
      if (seen.has(threadId)) return false;
      seen.add(threadId);
      return true;
    });
  }
  const position = Number(args.position ?? 0);
  return {
    accountId: state.info.id,
    queryState: String(state.version),
    canCalculateChanges: false,
    position,
    total: emails.length,
    ids: emails.slice(position, position + Number(args.limit ?? 50)).map((email) => email.id),
  };
}

function setEmails(state: AccountState, args: Args): Args {
  const oldState = String(state.version);
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, Args> = {};
  for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
    const email = state.emails.get(id);
    if (email === undefined) {
      notUpdated[id] = { type: "notFound" };
      continue;
    }
    // A member is there, with `true`, or is taken away, with `null` (RFC 8621 §4.1.1).
    const wrong = Object.keys(patch).filter((path) => path.includes("/") && patch[path] !== true && patch[path] !== null);
    if (wrong.length > 0) {
      notUpdated[id] = { type: "invalidProperties", properties: wrong };
      continue;
    }
    const next = applyPatch(email, patch);
    const unknown = Object.keys(next.mailboxIds ?? {}).some((one) => !state.info.mailboxes.some((mailbox) => mailbox.id === one));
    if (unknown) {
      // The folder. The real one says the same of a message that is not there.
      notUpdated[id] = { type: "notFound" };
      continue;
    }
    if (Object.keys(next.mailboxIds ?? {}).length !== 1) {
      // As in the real one, a message is in one folder: another device moved this one meanwhile.
      notUpdated[id] = { type: "invalidProperties", properties: ["mailboxIds"] };
      continue;
    }
    state.emails.set(id, next);
    updated[id] = null;
  }

  // The server's rule for a deletion: into Trash first, gone the second time.
  const trash = state.info.mailboxes.find((mailbox) => mailbox.role === "trash")?.id;
  const destroyed: string[] = [];
  const notDestroyed: Record<string, Args> = {};
  for (const id of (args.destroy ?? []) as readonly string[]) {
    const email = state.emails.get(id);
    if (email === undefined) {
      notDestroyed[id] = { type: "notFound" };
      continue;
    }
    if (trash === undefined || email.mailboxIds?.[trash] === true) state.emails.delete(id);
    else state.emails.set(id, { ...email, mailboxIds: { [trash]: true } });
    destroyed.push(id);
  }

  state.version += 1;
  return {
    accountId: state.info.id,
    oldState,
    newState: String(state.version),
    updated,
    notUpdated,
    destroyed,
    notDestroyed,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** RFC 8620 §3.7: `#ids` takes its value from an earlier response. */
function resolveReferences(args: Args, responses: readonly Invocation[]): Args {
  const out: Args = {};
  for (const [key, value] of Object.entries(args)) {
    if (!key.startsWith("#")) {
      out[key] = value;
      continue;
    }
    const { resultOf, name, path } = value as { resultOf: string; name: string; path: string };
    const source = responses.find(([method, , id]) => id === resultOf && method === name);
    if (source === undefined) {
      throw new MethodFailure("invalidResultReference", `no ${name} answer named ${resultOf}`);
    }
    out[key.slice(1)] = followPath(source[1], path.split("/").slice(1).map(decodePointerToken));
  }
  return out;
}

/** A JSON pointer where `*` maps over an array and flattens what it finds. */
function followPath(value: unknown, path: readonly string[]): unknown {
  const [step, ...rest] = path;
  if (step === undefined) return value;
  if (step === "*" && Array.isArray(value)) {
    return value.flatMap((item) => followPath(item, rest) as unknown[]);
  }
  return followPath((value as Args | undefined)?.[step], rest);
}

type Matcher = (email: DemoEmail) => boolean;

/** RFC 8621 §4.4.1, for the conditions this app sends. */
function matcher(filter: Args | null | undefined): Matcher {
  if (filter == null) return () => true;
  if (filter.operator === "AND") {
    const parts = (filter.conditions as readonly Args[]).map(matcher);
    return (email) => parts.every((part) => part(email));
  }
  if (filter.operator === "OR") {
    const parts = (filter.conditions as readonly Args[]).map(matcher);
    return (email) => parts.some((part) => part(email));
  }
  const tests = Object.entries(filter).map(([name, value]): Matcher => {
    switch (name) {
      case "inMailbox":
        return (email) => email.mailboxIds?.[value as string] === true;
      case "hasKeyword":
        // By its text, as servers did until they folded it: nobody here forgives a capital.
        return (email) => email.keywords?.[value as string] === true;
      case "notKeyword":
        return (email) => email.keywords?.[value as string] !== true;
      case "hasAttachment":
        return (email) => email.hasAttachment === value;
      case "after":
        return (email) => Date.parse(email.receivedAt) >= Date.parse(value as string);
      case "before":
        return (email) => Date.parse(email.receivedAt) < Date.parse(value as string);
      case "minSize":
        return (email) => (email.size ?? 0) >= (value as number);
      case "maxSize":
        return (email) => (email.size ?? 0) < (value as number);
      case "cc":
      case "bcc":
        return (email) => fold((email[name] ?? []).map((person) => `${person.name ?? ""} ${person.email}`).join(" ")).includes(fold(value as string).trim());
      case "inMailboxOtherThan":
        return (email) => Object.keys(email.mailboxIds ?? {}).some((id) => !(value as readonly string[]).includes(id));
      case "text":
        return textMatcher(value as string);
      default:
        throw new MethodFailure("unsupportedFilter", `the demonstration cannot filter by ${name}`);
    }
  });
  return (email) => tests.every((test) => test(email));
}

const fold = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ");

/** Every word, at the start of some word of the message, whatever its accents. */
function textMatcher(query: string): Matcher {
  const words = fold(query).split(" ").filter(Boolean);
  return (email) => {
    const people = [...(email.from ?? []), ...(email.to ?? []), ...(email.cc ?? [])];
    const haystack = fold(
      [
        "",
        email.subject ?? "",
        ...people.flatMap((person) => [person.name ?? "", person.email]),
        ...Object.values(email.bodyValues ?? {}).map((body) => body.value),
      ].join(" "),
    );
    return words.every((word) => haystack.includes(` ${word}`));
  };
}

/** The server has an index for these, and goes over a whole account for nothing else. */
function isAnswerable(filter: Args | null | undefined): boolean {
  if (filter == null) return true;
  const parts = filter.conditions as readonly Args[] | undefined;
  if (parts !== undefined) return filter.operator === "OR" ? parts.every(isAnswerable) : parts.some(isAnswerable);
  if (filter.hasAttachment === true || filter.notKeyword === "$seen" || filter.hasKeyword === "$flagged" || "after" in filter || "before" in filter) return true;
  return "text" in filter || "inMailbox" in filter || (typeof filter.hasKeyword === "string" && filter.hasKeyword.startsWith("$label:"));
}

/** RFC 8621 §5, with the marks and the escapes of the server. */
function snippets(state: AccountState, args: Args): Args {
  const words = new Set(wordsOf(args.filter as Args | null).flatMap((text) => fold(text).split(" ").filter(Boolean)));
  const marked = (text: string): string | null => {
    let some = false;
    const out = text
      .split(/([\p{L}\p{N}]+)/u)
      .map((part) => {
        const safe = part.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&#34;");
        if (![...words].some((word) => fold(part).startsWith(word))) return safe;
        some = true;
        return `<mark>${safe}</mark>`;
      })
      .join("");
    return some ? out : null;
  };
  const list = (args.emailIds as readonly string[]).flatMap((emailId) => {
    const email = state.emails.get(emailId);
    if (email === undefined) return [];
    const part = email.textBody?.[0];
    // A message that is only HTML has no text of its own here. Its preview does.
    const body = ((part?.type === "text/plain" ? email.bodyValues?.[part.partId ?? ""]?.value : undefined) ?? email.preview ?? "").replace(/\s+/g, " ");
    const at = Math.max(0, ...[...words].map((word) => body.toLowerCase().indexOf(word)));
    const from = at < 60 ? 0 : body.lastIndexOf(" ", at - 30) + 1;
    return [{ emailId, subject: marked(email.subject ?? ""), preview: marked(body.slice(from, from + 160)) }];
  });
  return { accountId: state.info.id, list, notFound: [] };
}

const wordsOf = (filter: Args | null): readonly string[] =>
  filter === null ? [] : Array.isArray(filter.conditions) ? (filter.conditions as readonly Args[]).flatMap(wordsOf) : typeof filter.text === "string" ? [filter.text] : [];

/** RFC 8620 §5.3 patches: a whole property, or one key inside a set. */
function applyPatch(email: DemoEmail, patch: Args): DemoEmail {
  const next = { ...email } as unknown as Args;
  for (const [path, value] of Object.entries(patch)) {
    const [property = "", member] = path.split("/");
    if (member === undefined) {
      next[property] = value;
      continue;
    }
    // Keywords are kept, and returned, in lower case (RFC 8621 §4.1.1).
    const key = property === "keywords" ? decodePointerToken(member).toLowerCase() : decodePointerToken(member);
    const others = Object.entries((next[property] ?? {}) as Args).filter(([name]) => name !== key);
    next[property] = Object.fromEntries(value === true ? [...others, [key, true]] : others);
  }
  return next as unknown as DemoEmail;
}

const FULL_RIGHTS: Mailbox["myRights"] = {
  mayReadItems: true,
  mayAddItems: true,
  mayRemoveItems: true,
  maySetSeen: true,
  maySetKeywords: true,
  mayCreateChild: true,
  mayRename: true,
  mayDelete: true,
  maySubmit: true,
};

function mailboxesOf(state: AccountState): Mailbox[] {
  const all = [...state.emails.values()];
  const threads = (list: readonly DemoEmail[]): number =>
    new Set(list.map((email) => email.threadId)).size;
  return state.info.mailboxes.map((mailbox, index) => {
    const emails = all.filter((email) => email.mailboxIds?.[mailbox.id] === true);
    const unread = emails.filter((email) => email.keywords?.$seen !== true);
    return {
      id: mailbox.id,
      name: mailbox.name,
      parentId: null,
      role: mailbox.role,
      sortOrder: index,
      totalEmails: emails.length,
      unreadEmails: unread.length,
      totalThreads: threads(emails),
      unreadThreads: threads(unread),
      myRights: FULL_RIGHTS,
      isSubscribed: true,
    };
  });
}

function threadsOf(state: AccountState): { id: string; emailIds: string[] }[] {
  const byThread = new Map<string, DemoEmail[]>();
  for (const email of state.emails.values()) {
    const thread = byThread.get(email.threadId);
    if (thread === undefined) byThread.set(email.threadId, [email]);
    else thread.push(email);
  }
  return [...byThread].map(([id, emails]) => ({
    id,
    emailIds: emails
      .sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : 1))
      .map((email) => email.id),
  }));
}
