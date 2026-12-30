/**
 * @jest-environment node
 *
 * Triage against a real Muu and a real mail server, with answers that never come.
 * What it needs, and when it is skipped: src/test/live.ts.
 */
import type { Email } from "@muu/core/mail/types";
import type { Verb } from "@muu/core/mail/wishes";
import { refetchEmails } from "@muu/core/mail/write";

import { SignIns } from "../accounts/signIns";
import { LivePhone, person, users } from "../test/live";
import type { Account } from "./accounts";
import { MailStore, snoozedFolder } from "./mailStore";
import type { Row } from "./rows";

const WRITES = /"(Email|Snooze|Mute)\/set"/;
const RUN = `m7-${Date.now()}`;

(users.length < 1 ? describe.skip : describe)("putting mail in order on a real server", () => {
  jest.setTimeout(180_000);
  const phone = new LivePhone();
  /** Of the next writes: what happens to the answer. */
  let lose: ("request" | "answer" | undefined)[] = [];
  let writes = 0;
  const { fetchImpl } = phone;
  Object.assign(phone, {
    fetchImpl: (async (input, init) => {
      const isWrite = typeof init?.body === "string" && WRITES.test(init.body);
      if (isWrite) writes += 1;
      const lost = isWrite ? lose.shift() : undefined;
      if (lost === "request") throw new TypeError("offline");
      const answer = await fetchImpl(input, init);
      if (lost === "answer") throw new TypeError("offline");
      return answer;
    }) satisfies typeof fetch,
  });
  const signIns = new SignIns(phone);
  const store = new MailStore(() => Promise.resolve());
  let ana: Account;

  const folder = (role: string): string => store.mailboxes(ana.key).find((mailbox) => mailbox.role === role)?.id ?? "";
  /** Where they are, and what is on them, asked to the server. */
  const have = async (ids: readonly string[]): Promise<unknown> => {
    const emails = await refetchEmails(store.client(ana.key)!, ana.ref.accountId, ids, ["id", "mailboxIds", "keywords"]);
    return Object.fromEntries(emails.map(({ id, mailboxIds, keywords }) => [id, [Object.keys(mailboxIds ?? {}), Object.keys(keywords ?? {}).filter((one) => !one.startsWith("$x")).sort()]]));
  };
  const rowOf = (subject: string): Row | undefined => store.getState().list.rows.find(({ latest }) => latest.subject?.endsWith(`${RUN} ${subject}`));
  /** A conversation of two in the inbox. */
  const converse = async (name: string): Promise<Row> => {
    const client = store.client(ana.key)!;
    const make = async (messageId: string, more: Record<string, unknown>): Promise<void> => {
      const text = { partId: "text", type: "text/plain" };
      const message = {
        mailboxIds: { [folder("inbox")]: true },
        from: [{ name: null, email: ana.address }],
        to: [{ name: null, email: ana.address }],
        messageId: [messageId],
        textBody: [text],
        bodyValues: { text: { value: "Hola" } },
        ...more,
      };
      const { methodResponses } = await client.call([["Email/set", { accountId: ana.ref.accountId, create: { message } }, "c"]]);
      if (methodResponses[0]?.[1].notCreated != null) throw new Error(JSON.stringify(methodResponses));
    };
    const first = `${RUN}.${name}.1@example.test`;
    await make(first, { subject: `${RUN} ${name}` });
    await make(`${RUN}.${name}.2@example.test`, { subject: `Re: ${RUN} ${name}`, inReplyTo: [first], references: [first] });
    for (let tries = 0; tries < 40; tries += 1) {
      await store.show({ kind: "inbox" }, true);
      const row = rowOf(name);
      if (row?.messages.length === 2) return row;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`${name} did not arrive`);
  };

  beforeAll(async () => {
    await signIns.load();
    const { address, password } = users[0]!;
    const found = await signIns.discover(address, new AbortController().signal);
    if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
    phone.person = (url) => person(url, address, password);
    expect(await signIns.signIn(found.server, address)).toMatchObject({ kind: "done" });
    await store.start(signIns.getState().signIns.map((item) => signIns.connection(item, { blocked: jest.fn(), clock: jest.fn() })));
    [ana] = store.getState().accounts as [Account];
  });
  afterAll(() => {
    store.close();
  });

  let failures = 0;
  beforeEach(() => {
    lose = [];
    failures = store.getState().failedAction;
  });
  const failed = (): number => store.getState().failedAction - failures;

  const later = (days: number): string => `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19)}Z`;
  const LATER = later(30);
  const VERBS: readonly Verb[] = [
    { kind: "archive" },
    { kind: "delete" },
    { kind: "spam" },
    { kind: "star" },
    { kind: "markRead" },
    { kind: "mute" },
    { kind: "label", set: { "$label:Obras": true } },
    { kind: "snooze", until: LATER },
  ];
  it.each(VERBS)("$kind ends the same with two answers lost, and undo puts it all back", async (verb) => {
    const row = await converse(verb.kind);
    const ids = row.messages.map(({ id }) => id);
    const before = await have(ids);
    await store.act(verb, [row]);
    expect(failed()).toBe(0);
    const after = await have(ids);
    if (verb.kind !== "mute") expect(after).not.toEqual(before);
    await store.undo();
    expect(failed()).toBe(0);
    expect(await have(ids)).toEqual(before);

    writes = 0;
    lose = ["answer", "request", undefined, "answer"];
    await store.act(verb, [row]);
    lose = [];
    expect(failed()).toBe(0);
    // Of a snooze it is asked first whether it is there already.
    expect(writes).toBeGreaterThan(verb.kind === "snooze" ? 0 : 2);
    expect(await have(ids)).toEqual(after);
    const muted = store.getState().mail[ana.key]?.muted.includes(row.threadId);
    expect(muted).toBe(verb.kind === "mute");
    await store.undo();
    expect(failed()).toBe(0);
    expect(await have(ids)).toEqual(before);
    await store.refresh();
    expect(store.getState().mail[ana.key]?.muted).not.toContain(row.threadId);
    for (const id of ids) expect(store.getState().mail[ana.key]?.snoozes).not.toHaveProperty(id);
    expect(rowOf(verb.kind)?.messages).toHaveLength(2);
    await store.act("delete", [rowOf(verb.kind)!]);
  });

  it("takes one message, and the other stays", async () => {
    const row = await converse("uno");
    const [older, newer] = row.messages as [Email, Email];
    lose = ["answer"];
    await store.deleteMessage(ana.key, newer);
    expect(await have([older.id, newer.id])).toEqual({
      [older.id]: [[folder("inbox")], expect.anything()],
      [newer.id]: [[folder("trash")], expect.anything()],
    });
    await store.refresh();
    expect(rowOf("uno")?.messages.map(({ id }) => id)).toEqual([older.id]);
    await store.undo();
    await store.refresh();
    expect(rowOf("uno")?.messages).toHaveLength(2);
    await store.act("delete", [rowOf("uno")!]);
  });

  it("leaves what another device moved where it put it", async () => {
    const row = await converse("ajeno");
    const other = new MailStore();
    await other.start(signIns.getState().signIns.map((item) => signIns.connection(item, { blocked: jest.fn(), clock: jest.fn() })));
    await other.act("spam", [row]);
    other.close();
    await store.act("archive", [row]);
    expect(failed()).toBe(0);
    expect(await have([row.latest.id])).toEqual({ [row.latest.id]: [[folder("junk")], expect.anything()] });
  });

  it("gives another hour to what sleeps, and wakes it", async () => {
    const row = await converse("dormir");
    await store.act({ kind: "snooze", until: LATER }, [row]);
    const asleep = snoozedFolder(store.getState().mail[ana.key]!)!;
    await store.show({ kind: "mailbox", mailboxId: asleep.id }, true);
    const hours = (): number[] => [...new Set(row.messages.map(({ id }) => store.getState().mail[ana.key]!.snoozes[id] ?? ""))].map((until) => Date.parse(until));
    expect(hours()).toEqual([Date.parse(LATER)]);
    await store.act({ kind: "snooze", until: later(60) }, [rowOf("dormir")!]);
    expect(failed()).toBe(0);
    expect(hours()[0]).toBeGreaterThan(Date.parse(later(59)));
    await store.undo();
    expect(hours()).toEqual([Date.parse(LATER)]);
    lose = ["answer"];
    writes = 0;
    await store.act("wake", [rowOf("dormir")!]);
    // Asked for once. Nobody knows how it ended, and the list has been read again.
    expect(writes).toBe(1);
    expect(store.getState().failure).toMatchObject({ kind: "unknown", readAgain: true });
    expect(rowOf("dormir")).toBeUndefined();
    await store.show({ kind: "inbox" }, true);
    // Woken once, and not twice.
    expect(rowOf("dormir")?.messages).toHaveLength(2);
    await store.act("delete", [rowOf("dormir")!]);
  });
});
