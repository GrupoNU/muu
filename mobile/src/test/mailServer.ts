import { ApiError } from "@muu/core/api/errors";
import type { JmapInvocation, JmapResponse, JmapSession } from "@muu/core/api/jmap";
import type { Email, Mailbox } from "@muu/core/mail/types";
import type { Identity } from "@muu/core/mail/write";

import { CAP_SYNC, type Server } from "../store/sync";

/** Numbers that look random, and are the same for the same seed. */
export function randomOf(seed: number): (below: number) => number {
  let state = seed + 0x6d2b79f5;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

export interface Message {
  readonly id: string;
  readonly n: number;
  readonly blob: string;
  thread: string;
  folder: string;
  /** Other folders it is in, as JMAP allows. */
  also: readonly string[];
  keywords: Record<string, true>;
  /** When it arrived, in seconds, and not always a whole one. */
  readonly second: number;
  /** What its sender wrote as a date, by which an old server sorts. */
  readonly written: number;
  created: number;
  changed: number;
  isDead: boolean;
}

interface Data {
  messages: Map<string, Message>;
  folders: { id: string; name: string; role: string | null }[];
  seq: number;
}
type Args = Readonly<Record<string, never>>;

/**
 * A mail server in memory, that speaks JMAP to the rounds. As `muu` it keeps the contract of
 * docs/specs/L2-exact-changes.md, with its pages that cut a transaction. As `old` it has the
 * defects of L2-mobile-store.md §7.1: changes by date, that lose some.
 */
export class MailServer implements Server {
  data: Data = { messages: new Map(), folders: [], seq: 1 };
  epoch = "e1";
  /** How it cleans HTML today. */
  policy = "1";
  /** What a message says, by its bytes. Without it, one line. */
  readonly texts = new Map<string, Partial<Email>>();
  /** What it can write from. Undefined: it is a server that only gives mail. */
  identities: readonly Partial<Identity>[] | undefined;
  private epochs = 1;
  private next = 1;
  /** What it gives at once. */
  limits = { query: 200, get: 500, changes: 500 };
  now: () => number = Date.now;
  /** Called before each call of a request, and so between two of them. */
  between: (name: string) => void = () => undefined;
  /** Fails a request: before anything is read, or with the answer lost. */
  fault: () => "before" | "after" | undefined = () => undefined;
  /** Of an old server: how long ago the transaction of a change began. */
  lag: () => number = () => 0;
  requests: string[][] = [];
  /** A client that asks more than this is one that does not end. */
  most = 6000;
  /** Awaited before each request, while the client waits and nothing moves. */
  before: () => Promise<void> = () => Promise.resolve();
  /** Gives its answer although the client cut the request. */
  isDeaf = false;
  sessions = 0;
  /** Requests for the text of messages. */
  reads = 0;
  /** Bytes of the answers, more or less. */
  bytes = 0;
  /** An answer, changed before it leaves. */
  spoil: (name: string, args: Record<string, unknown>) => readonly [string, Record<string, unknown>] = (name, args) => [name, args];

  constructor(readonly kind: "muu" | "old" = "muu", readonly accountId = "a1") {}

  // what happens to the mail

  private stamp(): number {
    return this.kind === "muu" ? this.data.seq : Math.max(this.now() - this.lag(), 1);
  }

  /** One transaction. */
  change(work: (touch: (message: Message) => void) => void): void {
    this.data.seq += 1;
    const at = this.stamp();
    work((message) => {
      message.changed = at;
    });
  }

  folder(name: string, role: string | null = null): string {
    const id = `f${(this.next += 1)}`;
    this.data.folders.push({ id, name, role });
    return id;
  }

  add(folder: string, second: number, { thread, blob, written = second, keywords = {}, also = [] }: { thread?: string; blob?: string; written?: number; keywords?: Record<string, true>; also?: readonly string[] } = {}): Message {
    const n = (this.next += 1);
    const at = this.stamp();
    const message = { id: `m${n}`, n, blob: blob ?? `b${n}-${this.epochs}`, thread: thread ?? `t${n}`, folder, also, keywords, second, written, created: at, changed: at, isDead: false };
    this.data.messages.set(message.id, message);
    return message;
  }

  deleteFolder(id: string): void {
    this.change((touch) => {
      for (const message of this.live()) {
        const left = placesOf(message).filter((place) => place !== id);
        if (left.length === placesOf(message).length) continue;
        const [folder, ...also] = left;
        if (folder === undefined) message.isDead = true;
        else Object.assign(message, { folder, also });
        touch(message);
      }
      this.data.folders = this.data.folders.filter((folder) => folder.id !== id);
    });
  }

  live(): readonly Message[] {
    return [...this.data.messages.values()].filter(({ isDead }) => !isDead);
  }

  // what happens to the server

  copy(): Data {
    return structuredClone(this.data);
  }

  /** As a backup comes back. This server says so, and gives no id twice; an old one does neither. */
  restore(data: Data): void {
    this.data = structuredClone(data);
    if (this.kind === "muu") this.renew();
    else this.next = Math.max(...[...data.messages.values()].map(({ n }) => n), ...data.folders.map(({ id }) => Number(id.slice(1))));
  }

  renew(): void {
    this.epochs += 1;
    this.epoch = `e${this.epochs}`;
    this.next += 1_000_000;
  }

  /** Filled again from nothing: the same mail, and every id is another one. */
  refill(): void {
    const { messages, folders } = this.data;
    const live = [...messages.values()].filter(({ isDead }) => !isDead);
    this.renew();
    this.data = { messages: new Map(), folders: [], seq: 1 };
    const ids = new Map(folders.map(({ id, name, role }) => [id, this.folder(name, role)]));
    const threads = new Map<string, string>();
    for (const { folder, also, second, thread, blob, written, keywords } of live) {
      const made = this.add(ids.get(folder) ?? "", second, { blob, written, also: also.map((id) => ids.get(id) ?? ""), keywords: { ...keywords }, ...(threads.has(thread) ? { thread: threads.get(thread) } : {}) } as never);
      threads.set(thread, made.thread);
    }
  }

  // JMAP

  session(): Promise<JmapSession> {
    this.sessions += 1;
    if (this.fault() !== undefined) return Promise.reject(new ApiError("network", "offline"));
    const { epoch, limits, accountId } = this;
    const capabilities = {
      "urn:ietf:params:jmap:core": { maxObjectsInGet: limits.get },
      "https://github.com/GrupoNU/muu/ns/prefs": {},
      ...(this.kind === "muu" ? { [CAP_SYNC]: { epoch, htmlPolicy: this.policy } } : {}),
    };
    return Promise.resolve({ capabilities, accounts: { [accountId]: {} }, state: this.sessionState } as unknown as JmapSession);
  }

  protected get sessionState(): string {
    return this.kind === "muu" ? `s-${this.epoch}-${this.policy}` : "s";
  }

  async call(calls: readonly JmapInvocation[], signal = new AbortController().signal): Promise<JmapResponse> {
    // As a network does, it lets others work. Without it, a client that asks for ever would stop the test and its clock.
    await new Promise((resolve) => setImmediate(resolve));
    await this.before();
    const abort = (): void => {
      if (signal.aborted && !this.isDeaf) throw new ApiError("aborted", "aborted");
    };
    abort();
    this.requests.push(calls.map(([name]) => name));
    if (this.requests.length > this.most) throw new Error("It asks for ever");
    const fault = this.fault();
    if (fault === "before") throw new ApiError("network", "offline");
    const { sessionState } = this;
    const done: JmapInvocation[] = [];
    for (const [name, given, id] of calls) {
      this.between(name);
      const args = this.resolve(given, done);
      const [said, answer] = args === undefined ? (["error", { type: "invalidResultReference" }] as const) : this.answer(name, args as Args);
      done.push([...this.spoil(said, answer), id]);
    }
    const response = JSON.parse(JSON.stringify({ methodResponses: done, sessionState })) as JmapResponse;
    this.bytes += JSON.stringify(response).length;
    await Promise.resolve();
    abort();
    if (fault === "after") throw new ApiError("network", "lost");
    return response;
  }

  private resolve(args: Readonly<Record<string, unknown>>, done: readonly JmapInvocation[]): Record<string, unknown> | undefined {
    const resolved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (!key.startsWith("#")) {
        resolved[key] = value;
        continue;
      }
      const { resultOf, name, path } = value as { resultOf: string; name: string; path: string };
      const [, from] = done.find(([said, , id]) => id === resultOf && said === name) ?? [];
      if (from === undefined) return undefined;
      const [, first = "", ...rest] = path.split("/");
      const list = from[first] as Record<string, unknown>[];
      resolved[key.slice(1)] = rest.length === 0 ? list : [...new Set(list.map((one) => one[rest[1] ?? ""]))];
    }
    return resolved;
  }

  protected answer(name: string, args: Args): readonly [string, Record<string, unknown>] {
    const { accountId } = this;
    const { ids, properties, sinceState, maxChanges, filter, position = 0, limit } = args as unknown as {
      ids: string[] | null;
      properties: string[];
      sinceState: string;
      maxChanges: number;
      filter: { inMailbox: string; before?: string };
      position?: number;
      limit: number;
    };
    if (ids !== null && ids !== undefined && ids.length > this.limits.get) return ["error", { type: "requestTooLarge" }];
    switch (name) {
      case "Email/get": {
        if (properties.includes("bodyValues")) this.reads += 1;
        const state = this.state();
        const found = (ids ?? []).map((id) => this.data.messages.get(id));
        const list = found.flatMap((message) => (message === undefined || message.isDead ? [] : [Object.fromEntries(Object.entries({ ...NOT_SAID, ...emailOf(message), ...bodyOf(message, this.policy), ...this.texts.get(message.blob) }).filter(([key]) => properties.includes(key)))]));
        return [name, { accountId, state, list, notFound: (ids ?? []).filter((_id, n) => found[n]?.isDead !== false) }];
      }
      case "Thread/get": {
        // Once through all of them, and not once for each id: with 100,000 that took a second.
        const members = new Map((ids ?? []).map((id): [string, string[]] => [id, []]));
        for (const { id, thread, isDead } of this.data.messages.values()) if (!isDead) members.get(thread)?.push(id);
        const list = [...members].map(([id, emailIds]) => ({ id, emailIds })).filter(({ emailIds }) => emailIds.length > 0);
        return [name, { accountId, state: "x", list, notFound: [...members].filter(([, { length }]) => length === 0).map(([id]) => id) }];
      }
      case "Identity/get":
        return this.identities === undefined ? ["error", { type: "unknownMethod" }] : [name, { accountId, state: "x", list: this.identities, notFound: [] }];
      case "Mailbox/get":
        return [name, { accountId, state: "x", list: this.mailboxes(), notFound: [] }];
      case "Email/query": {
        const before = filter.before === undefined ? Infinity : Date.parse(filter.before) / 1000;
        const dateOf = ({ second, written }: Message): number => (this.kind === "muu" ? second : written);
        const all = this.live()
          .filter((message) => placesOf(message).includes(filter.inMailbox) && dateOf(message) < before)
          .sort((a, b) => dateOf(b) - dateOf(a) || b.n - a.n);
        const most = Math.min(limit, this.limits.query);
        // An old one gives fewer, and says nothing.
        return [name, { accountId, queryState: "x", position, ids: all.slice(position, position + most).map(({ id }) => id), ...(most < limit && this.kind === "muu" ? { limit: most } : {}) }];
      }
      case "Email/set": {
        const { update = {} } = args as unknown as { update?: Record<string, Record<string, unknown>> };
        const live = Object.keys(update).filter((id) => this.data.messages.get(id)?.isDead === false);
        this.change((touch) => {
          for (const id of live) {
            const message = this.data.messages.get(id);
            if (message === undefined) continue;
            for (const [path, value] of Object.entries(update[id] ?? {})) {
              const [what, which = ""] = path.split("/");
              if (what === "keywords" && value === true) message.keywords = { ...message.keywords, [which]: true };
              else if (what === "keywords") message.keywords = Object.fromEntries(Object.entries(message.keywords).filter(([one]) => one !== which));
              else if (what === "mailboxIds" && value === true) message.folder = which;
            }
            touch(message);
          }
        });
        const gone = Object.keys(update).filter((id) => !live.includes(id));
        return [name, { accountId, oldState: "x", newState: this.state(), updated: Object.fromEntries(live.map((id) => [id, null])), notUpdated: Object.fromEntries(gone.map((id) => [id, { type: "notFound" }])) }];
      }
      case "Email/changes":
        return this.changes(sinceState, Math.min(maxChanges, this.limits.changes));
      default:
        return ["error", { type: "unknownMethod" }];
    }
  }

  /** Whole words of the subject, and not in Spam nor in Trash. */
  protected answers(message: Message, text: string): boolean {
    const apart = this.data.folders.filter(({ role }) => role === "junk" || role === "trash").map(({ id }) => id);
    const words = emailOf(message).subject?.toLowerCase().split(" ") ?? [];
    return !placesOf(message).some((id) => apart.includes(id)) && text.toLowerCase().split(" ").every((word) => words.includes(word));
  }

  private state(): string {
    if (this.kind === "muu") return `${this.epoch}-${this.data.seq}`;
    return String(Math.max(0, ...[...this.data.messages.values()].map(({ changed }) => changed)));
  }

  private changes(since: string, most: number): readonly [string, Record<string, unknown>] {
    const refused = ["error", { type: "cannotCalculateChanges" }] as const;
    const all = [...this.data.messages.values()].sort((a, b) => a.changed - b.changed || a.n - b.n);
    const isMuu = this.kind === "muu";
    const [epoch, seq = "0", id = "Infinity", first = seq] = isMuu ? since.split("-") : ["", since];
    if (isMuu ? epoch !== this.epoch || Number(seq) > this.data.seq : Number(since) > Number(this.state())) return refused;
    const [after, begun] = [Number(seq), Number(first)];
    const rest = all.filter(({ changed, n }) => changed > after || (changed === after && n > Number(id)));
    const some = rest.slice(0, most);
    const more = rest.length > some.length;
    const last = some.at(-1);
    const newState = !more || last === undefined ? this.state() : isMuu ? `${this.epoch}-${last.changed}-${last.n}-${begun}` : String(last.changed);
    const pick = (isWanted: (message: Message) => boolean): string[] => some.filter(isWanted).map((message) => message.id);
    return [
      "Email/changes",
      {
        accountId: this.accountId, oldState: since, newState, hasMoreChanges: more,
        created: pick(({ isDead, created }) => !isDead && created > begun),
        updated: pick(({ isDead, created }) => !isDead && created <= begun),
        destroyed: pick(({ isDead }) => isDead),
      },
    ];
  }

  mailboxes(): readonly Mailbox[] {
    const counts = new Map<string, { total: number; unread: number }>();
    for (const message of this.live()) {
      for (const id of placesOf(message)) {
        const { total, unread } = counts.get(id) ?? { total: 0, unread: 0 };
        counts.set(id, { total: total + 1, unread: unread + (message.keywords.$seen === true ? 0 : 1) });
      }
    }
    return this.data.folders.map(({ id, name, role }) => ({ id, name, role, parentId: null, totalEmails: counts.get(id)?.total ?? 0, unreadEmails: counts.get(id)?.unread ?? 0 }) as unknown as Mailbox);
  }
}

export const placesOf = ({ folder, also }: Message): readonly string[] => [...new Set([folder, ...also])];

/** As muud answers for what a message does not have. */
const NOT_SAID = { cc: null, bcc: null, replyTo: null, sender: null, messageId: null, inReplyTo: null, references: null, sentAt: null };

export function emailOf(message: Message): Email {
  const { id, blob, thread, keywords, second } = message;
  return {
    id, blobId: blob, threadId: thread, mailboxIds: Object.fromEntries(placesOf(message).map((folder) => [folder, true])), keywords: { ...keywords },
    receivedAt: new Date(second * 1000).toISOString().replace(".000Z", "Z"),
    from: [{ name: `From ${blob}`, email: `${blob}@example.org` }], to: [{ name: null, email: "ana@example.com" }],
    subject: `About ${blob}`, preview: `Text of ${blob}`, hasAttachment: blob.endsWith("3"), size: blob.length,
  };
}

/** It says which policy cleaned it, to tell one answer from another. */
export function bodyOf({ blob }: Pick<Message, "blob">, policy: string): Partial<Email> {
  const part = { partId: "1", blobId: null, size: 1, name: null, type: "text/html", charset: "utf-8", disposition: null, cid: null, language: null, location: null };
  return {
    htmlBody: [part], textBody: [part], bodyValues: { "1": { value: `<p>${blob} by ${policy}</p>`, isEncodingProblem: false, isTruncated: false } },
    attachments: blob.endsWith("3") ? [{ ...part, partId: "2", blobId: `${blob}-2`, name: "plan.pdf", type: "application/pdf", size: 9, disposition: "attachment" }] : [],
  };
}
