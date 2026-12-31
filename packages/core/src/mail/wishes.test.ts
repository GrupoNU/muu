import { describe, expect, it } from "vitest";

import { JmapClient, type JmapInvocation } from "../api/jmap";
import type { Email, Mailbox } from "./types";
import { carryOut, deletionOf, gathered, inverseOf, isRepeatable, wishesFor, withWish, type Conversation, type Folders, type Verb, type Wish } from "./wishes";

type Args = Record<string, unknown>;
interface Stored { folder: string; keywords: Set<string> }

const LATER = "2026-12-30T11:00:00Z";
const MAILBOXES = [
  ["inbox", "inbox"], ["archive", "archive"], ["sent", "sent"], ["drafts", "drafts"], ["trash", "trash"], ["junk", "junk"], ["works", null], ["snoozed", null],
].map(([id, role]) => ({ id, role, name: id })) as unknown as readonly Mailbox[];
const folders = (shown?: string): Folders => ({ mailboxes: MAILBOXES, shown, snoozed: "snoozed" });

/** The rules of muud that triage meets: one folder for each message, and what it says the second time. */
class Server {
  readonly mail = new Map<string, Stored>();
  readonly snoozes = new Map<string, string>();
  readonly muted = new Set<string>();
  /** Folders another device has erased. */
  readonly erased = new Set<string>();
  /** What it snoozes without keeping the hour. */
  readonly forgetful = new Set<string>();
  /** As a server up to 1.0, that refuses to snooze what is snoozed. */
  strict = false;
  readonly calls: JmapInvocation[] = [];
  /** Loses the answer (after) or the request (before) of the next writes. */
  lose: ("before" | "after" | undefined)[] = [];
  readonly client = new JmapClient(undefined, {
    baseUrl: "https://mail.example.com",
    fetchImpl: async (_input, init) => {
      await Promise.resolve();
      const { methodCalls } = JSON.parse(init?.body as string) as { methodCalls: JmapInvocation[] };
      const lost = methodCalls.some(([name]) => name.endsWith("/set")) ? this.lose.shift() : undefined;
      if (lost === "before") throw new TypeError("connection lost");
      const methodResponses = methodCalls.map(([name, args, id]) => [name, this.answer(name, args), id]);
      if (lost === "after") throw new TypeError("connection lost");
      return new Response(JSON.stringify({ methodResponses, sessionState: "1" }), { status: 200 });
    },
  });

  private answer(name: string, args: Args): Args {
    this.calls.push([name, args, ""]);
    const ids = args.ids as string[] | null;
    switch (name) {
      case "Email/get":
        return { list: (ids ?? []).flatMap((id) => this.email(id) ?? []) };
      case "Email/set": {
        const notUpdated: Args = {};
        for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
          const email = this.mail.get(id);
          if (email === undefined) {
            notUpdated[id] = { type: "notFound" };
            continue;
          }
          // As muud, and as the RFC says: a member is there, with `true`, or is taken away, with `null`.
          if (Object.values(patch).some((value) => value !== true && value !== null)) {
            notUpdated[id] = { type: "invalidProperties", properties: Object.keys(patch) };
            continue;
          }
          const where = new Set([email.folder]);
          for (const [key, value] of Object.entries(patch)) {
            const [property, one = ""] = key.split("/");
            const set = property === "keywords" ? email.keywords : where;
            if (value === true) set.add(one);
            else set.delete(one);
          }
          const [to] = [...where].filter((folder) => folder !== email.folder);
          // The same answer as for a message that is not there.
          if (to !== undefined && (this.erased.has(to) || !MAILBOXES.some((mailbox) => mailbox.id === to))) notUpdated[id] = { type: "notFound" };
          else if (where.size === 1) email.folder = [...where][0]!;
          else notUpdated[id] = { type: "invalidProperties", properties: ["mailboxIds"] };
        }
        for (const id of (args.destroy ?? []) as string[]) {
          const email = this.mail.get(id);
          if (email?.folder === "trash") this.mail.delete(id);
          else if (email !== undefined) email.folder = "trash";
        }
        return { notUpdated };
      }
      case "Snooze/get":
        return { list: [...this.snoozes].map(([id, until]) => ({ id, until })) };
      case "Snooze/set": {
        const notCreated: Args = {};
        for (const [key, { emailId, until }] of Object.entries((args.create ?? {}) as Record<string, { emailId: string; until: string }>)) {
          const email = this.mail.get(emailId);
          if (email === undefined) notCreated[key] = { type: "notFound" };
          else if (email.folder === "snoozed" && this.strict) notCreated[key] = { type: "forbidden", description: "the message is already snoozed" };
          else {
            email.folder = "snoozed";
            if (!this.forgetful.has(emailId)) this.snoozes.set(emailId, until);
          }
        }
        const notDestroyed: Args = {};
        for (const id of (args.destroy ?? []) as string[]) {
          const email = this.mail.get(id);
          if (email?.folder !== "snoozed") notDestroyed[id] = { type: "notFound" };
          else {
            this.mail.delete(id);
            this.mail.set(`${id}'`, { ...email, folder: "inbox" });
          }
        }
        return { notCreated, notDestroyed };
      }
      case "Mute/set": {
        const notCreated: Args = {};
        for (const [key, { threadId }] of Object.entries((args.create ?? {}) as Record<string, { threadId: string }>)) {
          if (threadId === "t") this.muted.add(threadId);
          else notCreated[key] = { type: "notFound" };
        }
        const notDestroyed: Args = {};
        for (const id of (args.destroy ?? []) as string[]) if (!this.muted.delete(id)) notDestroyed[id] = { type: "notFound" };
        return { notCreated, notDestroyed };
      }
      default:
        throw new Error(name);
    }
  }

  email(id: string): Email | undefined {
    const email = this.mail.get(id);
    return email === undefined
      ? undefined
      : { id, threadId: "t", mailboxIds: { [email.folder]: true }, keywords: Object.fromEntries([...email.keywords].map((one) => [one, true])) };
  }

  /** What the phone sees of these. */
  conversation(...ids: string[]): Conversation {
    const messages = ids.map((id) => this.email(id)!);
    return { threadId: "t", messages, latest: messages[messages.length - 1]! };
  }

  get now(): Record<string, string> {
    return Object.fromEntries([...this.mail].map(([id, { folder, keywords }]) => [id, [folder, ...[...keywords].sort()].join(" ")]));
  }
}

function serverWith(mail: Record<string, string>): Server {
  const server = new Server();
  for (const [id, words] of Object.entries(mail)) {
    const [folder = "", ...keywords] = words.split(" ");
    server.mail.set(id, { folder, keywords: new Set(keywords) });
  }
  return server;
}

/** Asks until somebody answers, as a phone does. */
async function insist(server: Server, wishes: readonly Wish[]) {
  const outcomes = [];
  for (const wish of wishes) {
    for (let tries = 0; ; tries += 1) {
      try {
        outcomes.push(await carryOut(server.client, "a", wish, { again: tries > 0 }));
        break;
      } catch (error) {
        if (!isRepeatable(wish) || tries > 5) throw error;
      }
    }
  }
  return outcomes;
}

const VERBS: readonly Verb[] = [
  { kind: "archive" }, { kind: "delete" }, { kind: "spam" }, { kind: "markRead" }, { kind: "markUnread" }, { kind: "star" }, { kind: "unstar" },
  { kind: "mute" }, { kind: "unmute" }, { kind: "move", to: "works" }, { kind: "label", set: { "$label:a": true, "$label:b": false } }, { kind: "snooze", until: LATER },
];
const MAIL = { m1: "inbox $seen", s1: "sent $seen", m2: "inbox $flagged $label:b" };

describe("what a verb means", () => {
  const { conversation } = { conversation: serverWith(MAIL).conversation("m1", "s1", "m2") };

  it("takes from the folder on the screen only what is in it", () => {
    expect(wishesFor({ kind: "archive" }, conversation, folders("inbox"))).toEqual([{ kind: "move", ids: ["m1", "m2"], from: "inbox", to: "archive" }]);
    expect(wishesFor({ kind: "delete" }, conversation, folders("inbox"))).toEqual([{ kind: "move", ids: ["m1", "m2"], from: "inbox", to: "trash" }]);
  });

  it("archives from a search what is in the Inbox, and nothing when there is none", () => {
    const found = serverWith({ a: "works", b: "inbox" }).conversation("a", "b");
    expect(wishesFor({ kind: "archive" }, found, folders())).toEqual([{ kind: "move", ids: ["b"], from: "inbox", to: "archive" }]);
    expect(wishesFor({ kind: "archive" }, serverWith({ a: "works" }).conversation("a"), folders())).toEqual([]);
  });

  it("moves from a search each message from where it is, and leaves the answers in Sent", () => {
    const found = serverWith({ a: "works", b: "inbox", c: "sent" }).conversation("a", "b", "c");
    expect(wishesFor({ kind: "delete" }, found, folders())).toEqual([
      { kind: "move", ids: ["a"], from: "works", to: "trash" },
      { kind: "move", ids: ["b"], from: "inbox", to: "trash" },
    ]);
    // Alone in Sent, it is what the row is about.
    expect(wishesFor({ kind: "delete" }, serverWith({ c: "sent" }).conversation("c"), folders())).toEqual([{ kind: "move", ids: ["c"], from: "sent", to: "trash" }]);
  });

  it("erases only for somebody who is looking at the Trash", () => {
    const thrown = serverWith({ a: "trash", b: "inbox" }).conversation("a", "b");
    expect(wishesFor({ kind: "delete" }, thrown, folders("trash"))).toEqual([{ kind: "erase", ids: ["a"] }]);
    expect(wishesFor({ kind: "delete" }, thrown, folders())).toEqual([{ kind: "move", ids: ["b"], from: "inbox", to: "trash" }]);
  });

  it("throws away one message from wherever it is, and leaves its conversation", () => {
    const email = (folder: string): Email => serverWith({ a: folder }).email("a")!;
    // Seen from the Inbox, an answer of one's own is still in Sent.
    for (const from of ["inbox", "sent", "works"]) {
      expect(deletionOf(email(from), folders("inbox"))).toEqual([{ kind: "move", ids: ["a"], from, to: "trash" }]);
    }
    expect(deletionOf(email("trash"), folders("inbox"))).toEqual([{ kind: "erase", ids: ["a"] }]);
    expect(deletionOf({ id: "gone", mailboxIds: {} }, folders("inbox"))).toEqual([]);
  });

  it("asks nothing for what is so already", () => {
    expect(wishesFor({ kind: "move", to: "inbox" }, conversation, folders("inbox"))).toEqual([]);
    expect(wishesFor({ kind: "markRead" }, serverWith({ a: "inbox $seen" }).conversation("a"), folders("inbox"))).toEqual([]);
    expect(wishesFor({ kind: "label", set: { "$label:b": true } }, conversation, folders("inbox"))).toEqual([{ kind: "keywords", ids: ["m1", "s1"], set: { "$label:b": true } }]);
  });

  it("mutes the conversation, and takes it out of the Inbox", () => {
    expect(wishesFor({ kind: "mute" }, conversation, folders("inbox"))).toEqual([
      { kind: "mute", threadIds: ["t"], muted: true },
      { kind: "move", ids: ["m1", "m2"], from: "inbox", to: "archive" },
    ]);
  });

  it("teaches the filter nothing about one's own mail, nor by snoozing", () => {
    // Out of Spam means "this is not spam", for every mailbox of the server.
    const spam = serverWith({ a: "junk" }).conversation("a");
    expect(wishesFor({ kind: "snooze", until: LATER }, spam, folders("junk"))).toEqual([]);
    expect(wishesFor({ kind: "snooze", until: LATER }, serverWith({ a: "trash" }).conversation("a"), folders("trash"))).toEqual([]);
    for (const from of ["sent", "drafts"]) {
      const own = serverWith({ a: from }).conversation("a");
      expect(wishesFor({ kind: "spam" }, own, folders(from))).toEqual([]);
      expect(wishesFor({ kind: "spam" }, own, folders())).toEqual([]);
    }
  });

  it("needs a folder to go to", () => {
    const bare = { mailboxes: MAILBOXES.filter(({ role }) => role === "inbox"), shown: "inbox" };
    for (const kind of ["archive", "delete", "spam"] as const) expect(wishesFor({ kind }, conversation, bare)).toEqual([]);
  });

  it("asks for the same about many in one go", () => {
    const wishes = ["m1", "m2"].flatMap((id) => wishesFor({ kind: "archive" }, serverWith(MAIL).conversation(id), folders("inbox")));
    expect(gathered(wishes)).toEqual([{ kind: "move", ids: ["m1", "m2"], from: "inbox", to: "archive" }]);
  });
});

describe("asking for it", () => {
  const LOSSES = [[], ["before"], ["after"], ["after", "after"], ["after", "before", "after"]] as const;

  it.each(VERBS.flatMap((verb) => LOSSES.map((lose) => ({ verb, lose, name: `${verb.kind}: ${lose.join(", ") || "none"}` }))))(
    "ends the same whatever answers are lost: $name",
    async ({ verb, lose }) => {
      const [calm, rough] = [serverWith(MAIL), serverWith(MAIL)];
      calm.muted.add("t");
      rough.muted.add("t");
      rough.lose = [...lose];
      const wishes = wishesFor(verb, calm.conversation("m1", "s1", "m2"), folders("inbox"));
      await insist(calm, wishes);
      const outcomes = await insist(rough, wishes);
      expect(rough.now).toEqual(calm.now);
      expect([rough.muted, rough.snoozes]).toEqual([calm.muted, calm.snoozes]);
      for (const outcome of outcomes) expect(outcome).toEqual({ refused: {}, elsewhere: [], gone: [] });
    },
  );

  it("leaves where it is what another device moved, and does not mind what is gone", async () => {
    const server = serverWith({ a: "inbox", b: "inbox", c: "inbox" });
    const wishes = wishesFor({ kind: "archive" }, server.conversation("a", "b", "c"), folders("inbox"));
    server.mail.get("a")!.folder = "works";
    server.mail.delete("b");
    expect(await insist(server, wishes)).toEqual([{ refused: {}, elsewhere: ["a"], gone: ["b"] }]);
    expect(server.now).toEqual({ a: "works", c: "archive" });
  });

  it("does not take a folder that is gone for a message that is gone", async () => {
    const server = serverWith({ a: "inbox", b: "inbox", c: "inbox" });
    server.erased.add("works");
    server.mail.delete("b");
    server.mail.get("c")!.folder = "sent";
    const [outcome] = await insist(server, [{ kind: "move", ids: ["a", "b", "c"], from: "inbox", to: "works" }]);
    expect(outcome).toEqual({ refused: { a: { type: "notFound" } }, elsewhere: ["c"], gone: ["b"] });
    expect(server.now).toEqual({ a: "inbox", c: "sent" });
  });

  it("says what the server really refuses", async () => {
    const server = serverWith({ a: "inbox" });
    const [outcome] = await insist(server, [{ kind: "move", ids: ["a"], from: "inbox", to: "nowhere" }]);
    expect(Object.keys(outcome!.refused)).toEqual(["a"]);
    const [snoozed] = await insist(server, [{ kind: "snooze", ids: ["a"], from: "inbox", until: LATER }]);
    expect(snoozed!.refused).toEqual({});
    // Another hour, to a server that does not take a second one.
    server.strict = true;
    const [again] = await insist(server, [{ kind: "snooze", ids: ["a"], from: "snoozed", until: "2026-12-31T11:00:00Z" }]);
    expect(Object.keys(again!.refused)).toEqual(["a"]);
  });

  it("never erases twice", async () => {
    const server = serverWith({ a: "trash" });
    server.lose = ["before"];
    await expect(insist(server, [{ kind: "erase", ids: ["a"] }])).rejects.toThrow();
    expect(server.now).toEqual({ a: "trash" });
  });

  it("wakes once: cut in half and asked for again, it would come back twice", async () => {
    const server = serverWith({ a: "snoozed" });
    server.lose = ["before"];
    await expect(insist(server, [{ kind: "wake", ids: ["a"] }])).rejects.toThrow();
    expect(server.now).toEqual({ a: "snoozed" });
  });

  it("says when what was snoozed does not have the hour that was asked for", async () => {
    // Woken in that same moment, or with the Message-ID of another one.
    const server = serverWith({ a: "inbox", b: "inbox" });
    server.forgetful.add("b");
    const [outcome] = await insist(server, [{ kind: "snooze", ids: ["a", "b"], from: "inbox", until: LATER }]);
    expect(outcome).toEqual({ refused: { b: { type: "notSnoozed" } }, elsewhere: [], gone: [] });
  });

  it("does not snooze what somebody took out of there meanwhile, nor what is not anywhere", async () => {
    const server = serverWith({ a: "inbox", b: "archive" });
    const [outcome] = await insist(server, [{ kind: "snooze", ids: ["a", "b", "c"], from: "inbox", until: LATER }]);
    expect(outcome).toEqual({ refused: {}, elsewhere: ["b"], gone: ["c"] });
    expect(server.now).toEqual({ a: "snoozed", b: "archive" });
  });

  it("does not put a crowd in one request", async () => {
    const ids = Array.from({ length: 600 }, (_, index) => `m${String(index)}`);
    const server = serverWith(Object.fromEntries(ids.map((id) => [id, "inbox"])));
    await insist(server, [{ kind: "move", ids, from: "inbox", to: "archive" }]);
    expect(server.calls.filter(([name]) => name === "Email/set")).toHaveLength(3);
    expect(new Set(Object.values(server.now))).toEqual(new Set(["archive"]));
  });
});

describe("on the screen and back", () => {
  /** Always the same numbers, so that a failure can be seen again. */
  function dice(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * below);
    };
  }
  const FOLDERS = ["inbox", "works", "sent", "archive"];
  const KEYWORDS = ["$seen", "$flagged", "$label:a", "$label:b"];

  it("paints what the server will say, and takes it back to what it was", async () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = dice(seed);
      const mail = Object.fromEntries(
        Array.from({ length: 1 + roll(4) }, (_, index) => [`m${String(index)}`, [FOLDERS[roll(4)], ...KEYWORDS.filter(() => roll(2) === 1)].join(" ")]),
      );
      const server = serverWith(mail);
      const verb = VERBS[roll(VERBS.length)]!;
      const shown = roll(3) === 0 ? undefined : FOLDERS[roll(4)];
      const seen = server.conversation(...Object.keys(mail));
      const wishes = wishesFor(verb, seen, folders(shown));
      const where = `seed ${String(seed)}, ${verb.kind}, ${shown ?? "a search"}, ${JSON.stringify(mail)}`;
      await insist(server, wishes);
      const painted = seen.messages.map((email) => wishes.reduce((now, wish) => withWish(now, wish, "snoozed"), email));
      expect(painted, where).toEqual(server.conversation(...Object.keys(mail)).messages);
      // What it was when it was asked for, and not what verb it was.
      const muted = verb.kind === "unmute";
      if (muted) server.muted.delete("t");
      const back = inverseOf(wishes, seen.messages, "snoozed");
      expect(back, where).toBeDefined();
      await insist(server, back!);
      expect(server.conversation(...Object.keys(mail)).messages, where).toEqual(seen.messages);
      expect(server.muted.has("t"), where).toBe(muted);
    }
  });

  it("has no way back from erasing, nor from waking", () => {
    expect(inverseOf([{ kind: "erase", ids: ["a"] }], [], "snoozed")).toBeUndefined();
    expect(inverseOf([{ kind: "wake", ids: ["a"] }], [], "snoozed")).toBeUndefined();
  });

  it("gives what was snoozed already the hour it had, if it is known", () => {
    const wishes: Wish[] = [{ kind: "snooze", ids: ["a", "b"], from: "snoozed", until: LATER }];
    expect(inverseOf(wishes, [], "snoozed", { a: "2026-12-29T11:00:00Z" })).toBeUndefined();
    const same = { a: "2026-12-29T11:00:00Z", b: "2026-12-29T11:00:00Z" };
    expect(inverseOf(wishes, [], "snoozed", same)).toEqual([{ ...wishes[0], until: "2026-12-29T11:00:00Z" }]);
  });

  it("wakes what was snoozed when nobody knows yet where that folder is", () => {
    expect(inverseOf([{ kind: "snooze", ids: ["a"], from: "inbox", until: LATER }], [], undefined)).toEqual([{ kind: "wake", ids: ["a"] }]);
  });
});
