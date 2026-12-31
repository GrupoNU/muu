/**
 * The subscription a server sends notices to, as a client asks for it
 * (docs/specs/L2-push.md §5). What is inside a notice is nothing of this: a phone opens it
 * without any JavaScript.
 */

import { CAP_CORE, VENDOR_NS, type JmapClient, type JmapSession } from "../api/jmap";

export const CAP_PUSH = `${VENDOR_NS}push`;
export const CAP_VAPID = "urn:ietf:params:jmap:webpush-vapid";

/** What a server offers to this session. */
export interface PushOffer {
  /** The key of the server. A relay takes notices for this phone from it and from nobody else. */
  readonly vapidKey: string;
  /** The hosts it can send to. */
  readonly hosts: readonly string[];
  /** `none`: it says that there is mail, and not from whom. */
  readonly tellsWho: boolean;
  readonly most: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Undefined: this server sends none, or not to this session. */
export function pushOfferOf(session: Pick<JmapSession, "capabilities"> | undefined): PushOffer | undefined {
  const { [CAP_VAPID]: vapid, [CAP_PUSH]: ours } = session?.capabilities ?? {};
  if (!isRecord(vapid) || !isRecord(ours) || typeof vapid.applicationServerKey !== "string" || vapid.applicationServerKey === "") return undefined;
  const { pushHosts: hosts, maxSubscriptions: most } = ours;
  return {
    vapidKey: vapid.applicationServerKey,
    hosts: Array.isArray(hosts) ? hosts.filter((host) => typeof host === "string") : [],
    tellsWho: ours.contentPolicy !== "none",
    most: typeof most === "number" && most >= 1 ? most : 1,
  };
}

/** What is wanted of one account: the folders whose new mail is told, and the one that is counted. */
export interface PushWish {
  readonly accountId: string;
  readonly folders: readonly string[];
  readonly inbox: string | undefined;
}

/** What a notice says. Never a word of the message, that no server offers either. */
const PROPERTIES = ["id", "threadId", "mailboxIds", "receivedAt", "from", "subject"];

/** The three maps of a subscription. The same wishes are the same text, to compare them. */
export function mapsOf(wishes: readonly PushWish[]): Readonly<Record<"emailPush" | "emailCount" | "muuNotices", unknown>> {
  const all = [...wishes].sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
  const of = <T>(make: (wish: PushWish) => T | undefined): Record<string, T> =>
    Object.fromEntries(all.flatMap((wish) => {
      const value = make(wish);
      return value === undefined ? [] : [[wish.accountId, value]];
    }));
  const emailPush = of(({ folders }) => {
    const [first, ...others] = [...folders].sort();
    if (first === undefined) return undefined;
    const filter = others.length === 0 ? { inMailbox: first } : { operator: "OR", conditions: [first, ...others].map((inMailbox) => ({ inMailbox })) };
    return { filter, properties: PROPERTIES, urgency: "high" };
  });
  const emailCount = of(({ inbox }) => (inbox === undefined ? undefined : { mailboxId: inbox, property: "unreadEmails", urgency: "low" }));
  return { emailPush, emailCount, muuNotices: of(() => ({ kinds: null })) };
}

export type SubscriptionState = "pending" | "active" | "suspended" | "closing" | "unknown";
const STATES: readonly string[] = ["pending", "active", "suspended", "closing"];

export interface ServerSubscription {
  readonly id: string;
  readonly deviceClientId: string;
  readonly state: SubscriptionState;
}

export interface NewSubscription {
  readonly deviceClientId: string;
  readonly url: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
  readonly wishes: readonly PushWish[];
}

/** The server said no, with its own code. */
export class PushRefused extends Error {
  constructor(readonly code: string) {
    super(`push: the server refused (${code})`);
    this.name = "PushRefused";
  }
}

/** The subscriptions of the session of `client`. A server shows nobody else's. */
export class PushSubscriptions {
  constructor(private readonly client: Pick<JmapClient, "call">) {}

  /** What there is, and the state of the session: when it changes, so may have the key. */
  async list(): Promise<{ readonly subscriptions: readonly ServerSubscription[]; readonly sessionState: string }> {
    const { answer, sessionState } = await this.ask("get", { ids: null, properties: ["id", "deviceClientId", "muu:state"] });
    const list = Array.isArray(answer.list) ? answer.list.filter(isRecord) : [];
    return {
      sessionState,
      subscriptions: list.flatMap(({ id, deviceClientId, "muu:state": state }) =>
        typeof id !== "string" ? [] : [{ id, deviceClientId: typeof deviceClientId === "string" ? deviceClientId : "", state: (STATES.includes(state as string) ? state : "unknown") as SubscriptionState }],
      ),
    };
  }

  /** Its id. Nothing is sent to it until {@link verify}. */
  async create({ wishes, ...asked }: NewSubscription): Promise<string> {
    const { answer } = await this.ask("set", { create: { s: { ...asked, types: [], ...mapsOf(wishes) } } });
    const made = isRecord(answer.created) ? answer.created.s : undefined;
    if (!isRecord(made) || typeof made.id !== "string") throw refusal(answer.notCreated, "s");
    return made.id;
  }

  /** Gives back what the server sent there, that only who has the keys could read. */
  verify(id: string, verificationCode: string): Promise<void> {
    return this.update(id, { verificationCode });
  }

  change(id: string, wishes: readonly PushWish[]): Promise<void> {
    return this.update(id, mapsOf(wishes));
  }

  /** One that is not there any more is what was wanted. */
  async destroy(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const { answer } = await this.ask("set", { destroy: ids });
    const refused = isRecord(answer.notDestroyed) ? Object.entries(answer.notDestroyed) : [];
    for (const [id, error] of refused) if (!isRecord(error) || error.type !== "notFound") throw refusal(answer.notDestroyed, id);
  }

  private async update(id: string, patch: Readonly<Record<string, unknown>>): Promise<void> {
    const { answer } = await this.ask("set", { update: { [id]: patch } });
    if (!isRecord(answer.updated) || !(id in answer.updated)) throw refusal(answer.notUpdated, id);
  }

  private async ask(method: "get" | "set", args: Readonly<Record<string, unknown>>): Promise<{ readonly answer: Readonly<Record<string, unknown>>; readonly sessionState: string }> {
    const { methodResponses, sessionState } = await this.client.call([[`PushSubscription/${method}`, args, "p"]], [CAP_CORE, CAP_PUSH]);
    const [name, answer = {}] = methodResponses[0] ?? [];
    if (name !== `PushSubscription/${method}`) throw new PushRefused(typeof answer.type === "string" ? answer.type : "unknown");
    return { answer, sessionState };
  }
}

function refusal(all: unknown, id: string): PushRefused {
  const error = isRecord(all) ? all[id] : undefined;
  return new PushRefused(isRecord(error) && typeof error.type === "string" ? error.type : "unknown");
}
