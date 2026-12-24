import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, SESSION_ENDPOINT } from "@muu/core/api/jmap";
import { decodePointerToken } from "@muu/core/mail/labels";
import { CAP_PREFS } from "@muu/core/mail/prefs";
import { CAP_TRIAGE } from "@muu/core/mail/triage";
import type { Email, Mailbox, MailboxRole } from "@muu/core/mail/types";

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
  readonly info: DemoAccount;
  readonly emails: Map<string, DemoEmail>;
  prefs: Readonly<Record<string, unknown>>;
  version: number;
}

export class DemoServer {
  private readonly accounts = new Map<string, AccountState>();

  constructor(readonly data: DemoServerData) {
    for (const info of data.accounts) {
      this.accounts.set(info.id, {
        info,
        emails: new Map(info.emails.map((email) => [email.id, email])),
        prefs: info.prefs,
        version: 1,
      });
    }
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
      answer = new Response(demoPart(url.searchParams.get("type") ?? ""));
    }
    if (method === "POST" && url.pathname === "/jmap/api") {
      const request = JSON.parse(init?.body as string) as { methodCalls: Invocation[] };
      answer = json(this.handle(request.methodCalls));
    }
    return Promise.resolve(answer);
  };

  private session(): Args {
    const capabilities = {
      [CAP_CORE]: {},
      [CAP_MAIL]: {},
      [CAP_SUBMISSION]: {},
      [CAP_PREFS]: {},
      [CAP_TRIAGE]: { snoozeMailboxName: "Snoozed" },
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
    const state = this.accounts.get(args.accountId as string);
    if (state === undefined) throw new MethodFailure("accountNotFound", "no such account");
    switch (name) {
      case "Mailbox/get":
        return found(state, args, mailboxesOf(state));
      case "Email/query":
        return queryEmails(state, args);
      case "Email/get":
        return found(state, args, [...state.emails.values()]);
      case "Email/set":
        return setEmails(state, args);
      case "Thread/get":
        return found(state, args, threadsOf(state));
      case "Prefs/get":
        return found(state, args, [{ id: "singleton", ...state.prefs }]);
      case "Prefs/set": {
        const { singleton } = args.update as { readonly singleton: Args };
        state.prefs = { ...state.prefs, ...singleton };
        return { accountId: state.info.id, updated: { singleton: null } };
      }
      case "Identity/get": {
        const { ownerName: name, address: email } = state.info;
        const identity = { id: "primary", name, email };
        return found(state, args, [identity]);
      }
      case "EmailSubmission/query":
        return {
          accountId: state.info.id,
          queryState: String(state.version),
          ids: state.info.submissions.map((submission) => submission.id),
          position: 0,
        };
      case "EmailSubmission/get":
        return found(
          state,
          args,
          state.info.submissions.map((submission) => ({ ...submission, undoStatus: "pending" })),
        );
      default:
        throw new MethodFailure("unknownMethod", `the demonstration does not answer ${name}`);
    }
  }
}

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
  let emails = [...state.emails.values()]
    .filter(matches)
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
    state.emails.set(id, applyPatch(email, patch));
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
  const tests = Object.entries(filter).map(([name, value]): Matcher => {
    switch (name) {
      case "inMailbox":
        return (email) => email.mailboxIds?.[value as string] === true;
      case "hasKeyword":
        return (email) => email.keywords?.[value as string] === true;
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

/** RFC 8620 §5.3 patches: a whole property, or one key inside a set. */
function applyPatch(email: DemoEmail, patch: Args): DemoEmail {
  const next = { ...email } as unknown as Args;
  for (const [path, value] of Object.entries(patch)) {
    const [property = "", member] = path.split("/");
    if (member === undefined) {
      next[property] = value;
      continue;
    }
    const key = decodePointerToken(member);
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
