/**
 * @jest-environment node
 *
 * Writing and sending against a real Muu and a real mail server, where the mail
 * really arrives. What it needs, and when it is skipped: src/test/live.ts. Both
 * mailboxes are of the same server, and nothing is written to any other.
 */
import { CAP_CORE, CAP_MAIL, CAP_SUBMISSION, type JmapClient } from "@muu/core/api/jmap";
import { fetchMessageDetail } from "@muu/core/mail/api";
import { createMessage } from "@muu/core/mail/delivery";
import { drainOutbox, type OutboxItem } from "@muu/core/mail/outbox";
import { sendQueued } from "@muu/core/mail/queuedSend";
import { destroyMessages, refetchEmails } from "@muu/core/mail/write";
import type { Email } from "@muu/core/mail/types";

import { SignIns } from "../accounts/signIns";
import type { Account } from "../state/accounts";
import { MailStore } from "../state/mailStore";
import { LivePhone, person, until, users } from "../test/live";
import type { LocalDraft } from "./draft";
import { DraftFiles } from "./draftFiles";
import { fileBody } from "./fileBody";
import { MemoryWriting } from "./memoryWriting";
import { answer, forward, newMessage, type Beginning, type QuoteWords } from "./quote";
import { Writing } from "./writing";

const RUN = Date.now().toString(36);
const WORDS: QuoteWords = {
  wrote: (date, sender) => `${date}, ${sender}:`,
  forwarded: "--- Fwd ---",
  from: "From",
  date: "Date",
  subject: "Subject",
  to: "To",
  cc: "Cc",
  formatDate: (date) => date ?? "",
  cut: "[...]",
};
let names = 0;
const newName = (): string => `live-${RUN}-${(names += 1)}`;

/** Loses the request number N on its way there or its answer on its way back. */
interface Trouble {
  readonly at: number;
  readonly moment: "before" | "after";
}

(users.length < 2 ? describe.skip : describe)("against a real server", () => {
  jest.setTimeout(900_000);
  const phone = new LivePhone();
  const signIns = new SignIns(phone);
  const store = new MailStore();
  const quiet = { blocked: jest.fn(), clock: jest.fn() };
  let ana: Account;
  let eva: Account;
  let count = 0;
  let trouble: Trouble | undefined;
  const said: string[] = [];

  /** The phone's connection, that fails when told: only for what an engine asks. */
  const shaky =
    (alive: { on: boolean }) =>
    (fetchImpl: typeof fetch): typeof fetch =>
    async (input, init) => {
      const nth = (count += 1);
      const lost = (moment: Trouble["moment"]): boolean => !alive.on || (trouble?.moment === moment && trouble.at === nth);
      if (lost("before")) throw new TypeError("offline");
      const answered = await fetchImpl(input, init);
      if (lost("after")) throw new TypeError("offline");
      return answered;
    };

  /** The app starts, on what is on its disk. */
  const start = async (disk: MemoryWriting, now = Date.now): Promise<{ writing: Writing; kill: () => void }> => {
    const alive = { on: true };
    const writing = new Writing({
      files: new DraftFiles(disk),
      reach: (ref) => {
        const reach = store.reach(ref);
        if (reach === undefined) return undefined;
        const fetchImpl = shaky(alive)(reach.fetchImpl);
        const client = Object.create(reach.client) as JmapClient;
        Object.assign(client, { fetchImpl });
        return { ...reach, client, fetchImpl, undoSeconds: 5 };
      },
      random: newName,
      upload: fileBody,
      forgetPlace: () => Promise.resolve(true),
      now,
    });
    await writing.load(signIns.getState().signIns.map(({ id }) => id));
    return {
      writing,
      kill: () => {
        alive.on = false;
        writing.close();
      },
    };
  };

  const beginning = (account: Account): Beginning => ({
    account: account.ref,
    id: newName(),
    now: Date.now(),
    newId: newName,
    identities: store.getState().mail[account.key]?.identities ?? [],
    ownAddresses: account.ownAddresses,
    signature: undefined,
  });
  const write = async (writing: Writing, from: Account, to: Account, subject: string, change: Partial<LocalDraft> = {}): Promise<string> => {
    const { draft } = newMessage(beginning(from));
    await writing.begin(draft);
    writing.edit(draft.id, (one) => ({
      ...one,
      to: [{ name: null, email: to.address }],
      subject,
      body: { text: "Hola\nmundo", spans: [{ start: 0, end: 4, style: "bold" }] },
      ...change,
    }));
    return draft.id;
  };

  /** The same, for a server that somebody is killing meanwhile, which is worth trying. */
  const inside: typeof look = async (...what) => {
    for (let tries = 0; ; tries += 1) {
      try {
        return await look(...what);
      } catch (error) {
        if (tries === 10) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  };
  /** Everything in one folder that starts with a subject. */
  const look = async (account: Account, role: string, subject: string): Promise<readonly Email[]> => {
    const client = store.client(account.key)!;
    const { accountId } = account.ref;
    const mailbox = store.mailboxes(account.key).find((one) => one.role === role)?.id;
    const { methodResponses } = await client.call([
      ["Email/query", { accountId, filter: { inMailbox: mailbox }, sort: [{ property: "receivedAt", isAscending: false }], limit: 200 }, "q"],
      ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["id", "subject", "messageId", "threadId", "inReplyTo", "to", "cc", "bcc", "attachments", "hasAttachment"] }, "g"],
    ]);
    return (methodResponses[1]?.[1].list as Email[]).filter((email) => email.subject?.startsWith(subject));
  };
  const settled = async (writing: Writing, ms = 180_000): Promise<void> => {
    await until("everything to leave", () => writing.getState().drafts.size === 0, ms).catch((error: unknown) => {
      const { drafts, waiting } = writing.getState();
      const left = [...drafts.values()].map(({ id, subject, sending, refile }) => ({ subject, sending, refile, waiting: waiting.has(id) }));
      throw new Error(`still here: ${JSON.stringify(left)}`, { cause: error });
    });
  };
  const arrives = async (to: Account, subject: string, how = 1): Promise<readonly Email[]> => {
    let found: readonly Email[] = [];
    const end = Date.now() + 60_000;
    while (found.length < how && Date.now() < end) {
      found = await inside(to, "inbox", subject);
      if (found.length < how) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return found;
  };

  beforeAll(async () => {
    await signIns.load();
    for (const { address, password } of users) {
      const found = await signIns.discover(address, new AbortController().signal);
      if (found.status !== "found" && found.status !== "confirm") throw new Error(`${address}: ${found.status}`);
      phone.person = (url) => person(url, address, password);
      expect(await signIns.signIn(found.server, address)).toMatchObject({ kind: "done" });
    }
    await store.start(signIns.getState().signIns.map((item) => signIns.connection(item, quiet)));
    [ana, eva] = store.getState().accounts as [Account, Account];
  });
  afterAll(() => {
    store.close();
    process.stdout.write(`${said.join("\n")}\n`);
  });

  it("deletes as many times as it is asked, and the message stays in Trash", async () => {
    await store.show({ kind: "inbox" }, true);
    const row = store.getState().list.rows.find(({ messages }) => messages.length === 1)!;
    const { ref } = store.account(row.account)!;
    const client = store.client(row.account)!;
    const trash = store.mailboxes(row.account).find((mailbox) => mailbox.role === "trash")?.id ?? "";
    const where = async (): Promise<string[] | undefined> => {
      const [email] = await refetchEmails(client, ref.accountId, [row.latest.id], ["id", "mailboxIds"]);
      return email === undefined ? undefined : Object.keys(email.mailboxIds ?? {});
    };
    // The same row each time, as after an answer that did not come.
    for (let times = 0; times < 3; times += 1) {
      await store.act("delete", [row]);
      expect(await where()).toEqual([trash]);
    }
    await store.undo();
    expect(await where()).not.toEqual([trash]);
    expect(store.getState().failedAction).toBe(0);
    // What it was before: the second one erased it.
    await destroyMessages(client, ref.accountId, [row.latest.id]);
    expect(await where()).toEqual([trash]);
    await destroyMessages(client, ref.accountId, [row.latest.id]);
    expect(await where()).toBeUndefined();
    await store.show({ kind: "inbox" }, true);
  });

  it("sends a message with a file, once, and files it once", async () => {
    const disk = new MemoryWriting();
    const { writing } = await start(disk);
    const subject = `${RUN} plano`;
    const id = await write(writing, ana, eva, subject, { bcc: [{ name: null, email: ana.address }] });
    const file = "x".repeat(3_000_000);
    const from = Date.now();
    await writing.attach(id, { name: "plano.pdf", type: "application/pdf", size: file.length }, (path) => {
      disk.held.set(path, file);
      phone.uploads.set(path, file);
      return Promise.resolve(file.length);
    });
    expect(writing.send(id)).toBeUndefined();
    await until("the server to have it", () => writing.find(id)?.sending?.stage === "submitted", 60_000);
    said.push(`3 MB, made and submitted: ${Date.now() - from} ms`);
    await settled(writing);
    const [got] = await arrives(eva, subject);
    expect(got?.attachments).toMatchObject([{ name: "plano.pdf", size: file.length }]);
    // Whoever was hidden stays hidden.
    expect(got?.bcc ?? []).toEqual([]);
    expect(await inside(ana, "sent", subject)).toHaveLength(1);
    expect(await inside(ana, "drafts", subject)).toHaveLength(0);
    expect(disk.held.size).toBe(0);
  });

  it("keeps one draft however many times it changes, and leaves none of the others in Trash", async () => {
    const { writing } = await start(new MemoryWriting());
    const subject = `${RUN} borrador`;
    const id = await write(writing, ana, eva, subject);
    for (let turn = 0; turn < 4; turn += 1) {
      writing.edit(id, (one) => ({ ...one, body: { text: `vuelta ${turn}`, spans: [] } }));
      await writing.leaveScreen();
      await until("the draft", () => writing.find(id)?.saved?.edits === writing.find(id)?.edits && writing.find(id)?.old === undefined);
    }
    expect(await inside(ana, "drafts", subject)).toHaveLength(1);
    expect(await inside(ana, "trash", subject)).toHaveLength(0);
    writing.discard(id);
    await settled(writing);
    expect(await inside(ana, "drafts", subject)).toHaveLength(0);
    expect(await inside(ana, "trash", subject)).toHaveLength(1);
  });

  it("calls a message back, and it never arrives", async () => {
    const { writing } = await start(new MemoryWriting());
    const subject = `${RUN} arrepentido`;
    const id = await write(writing, ana, eva, subject);
    writing.send(id);
    await until("the server to have it", () => writing.find(id)?.sending?.stage === "submitted");
    writing.undo(id);
    await until("it to be back", () => writing.find(id)?.sending === undefined && writing.find(id)?.refile === undefined);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    expect(await inside(eva, "inbox", subject)).toHaveLength(0);
    expect(await inside(ana, "sent", subject)).toHaveLength(0);
    expect(await inside(ana, "drafts", subject)).toHaveLength(1);
    // Corrected and sent, it arrives once.
    writing.edit(id, (one) => ({ ...one, subject: `${subject} no` }));
    expect(writing.send(id)).toBeUndefined();
    await settled(writing);
    expect((await arrives(eva, subject)).map((email) => email.subject)).toEqual([`${subject} no`]);
    expect(await inside(ana, "drafts", subject)).toHaveLength(0);
  });

  it("sends each message once whichever request is lost, and whether or not the app survives it", async () => {
    const cases = Array.from({ length: 12 }, (_, at) => at + 1).flatMap((at) =>
      (["before", "after"] as const).flatMap((moment) => [true, false].map((dies) => ({ at, moment, dies }))),
    );
    const subject = `${RUN} perdido`;
    const running: Writing[] = [];
    for (const [index, { at, moment, dies }] of cases.entries()) {
      const disk = new MemoryWriting();
      const first = await start(disk);
      const id = await write(first.writing, ana, eva, `${subject} ${index}.`);
      count = 0;
      trouble = { at, moment };
      expect(first.writing.send(id)).toBeUndefined();
      // Until the request that is lost was made, or there were not so many.
      await until("the trouble", () => count >= at || first.writing.find(id)?.sending?.stage === "submitted", 30_000);
      if (dies) {
        first.kill();
        await new Promise((resolve) => setTimeout(resolve, 100));
        trouble = undefined;
        running.push((await start(disk)).writing);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 100));
        running.push(first.writing);
      }
    }
    trouble = undefined;
    for (const writing of running) await settled(writing, 180_000);
    const got = (await arrives(eva, subject, cases.length)).map((email) => email.subject);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    expect((await inside(eva, "inbox", subject)).map((email) => email.subject).sort()).toEqual([...new Set(got)].sort());
    expect(got).toHaveLength(cases.length);
    expect(await inside(ana, "sent", subject)).toHaveLength(cases.length);
    expect(await inside(ana, "drafts", subject)).toHaveLength(0);
    said.push(`${cases.length} messages, each with one request lost: ${got.length} arrived, none twice`);
  });

  it("answers in the conversation, with the design of what it quotes, and passes on the files", async () => {
    const { writing } = await start(new MemoryWriting());
    const [plan] = await arrives(eva, `${RUN} plano`);
    const client = store.client(eva.key)!;
    const { email } = await fetchMessageDetail(client, eva.ref.accountId, plan?.id ?? "");
    const reply = answer(email!, true, beginning(eva), WORDS);
    expect(reply.draft.to.map((one) => one.email)).toEqual([ana.address]);
    await writing.begin(reply.draft, reply.quote);
    writing.edit(reply.draft.id, (one) => ({ ...one, body: { text: "Recibido", spans: [] } }));
    expect(writing.send(reply.draft.id)).toBeUndefined();
    const passed = forward(email!, beginning(eva), WORDS);
    await writing.begin(passed.draft, passed.quote);
    writing.edit(passed.draft.id, (one) => ({ ...one, to: [{ name: null, email: ana.address }] }));
    expect(writing.send(passed.draft.id)).toBeUndefined();
    await settled(writing);
    const [answered] = await arrives(ana, `Re: ${RUN} plano`);
    expect(answered?.inReplyTo).toEqual(plan?.messageId);
    const [mine] = await inside(ana, "sent", `${RUN} plano`);
    expect(answered?.threadId).toBe(mine?.threadId);
    const { email: whole } = await fetchMessageDetail(store.client(ana.key)!, ana.ref.accountId, answered?.id ?? "");
    const html = Object.values(whole?.bodyValues ?? {}).map(({ value }) => value).join();
    expect(html).toMatch(/<blockquote[^>]*type="cite"/);
    expect(html).toContain("<b>Hola</b>");
    const [forwarded] = await arrives(ana, `Fwd: ${RUN} plano`);
    expect(forwarded?.attachments).toMatchObject([{ name: "plano.pdf", size: 3_000_000 }]);
  });

  it("says that it was not sent when the mail server does not take it", async () => {
    const { writing } = await start(new MemoryWriting());
    const subject = `${RUN} a nadie`;
    const id = await write(writing, ana, eva, subject, { to: [{ name: null, email: `nobody-${RUN}@${eva.address.split("@")[1] ?? ""}` }] });
    writing.send(id);
    await until("the refusal", () => writing.find(id)?.sending?.stage === "refused", 60_000);
    expect(writing.find(id)?.sending).toMatchObject({ code: "notDelivered" });
    said.push(`refused: ${JSON.stringify(writing.find(id)?.sending)}`);
    await until("it to go back to Drafts", () => writing.find(id)?.refile === undefined);
    expect(await inside(ana, "sent", subject)).toHaveLength(0);
    expect(await inside(ana, "drafts", subject)).toHaveLength(1);
    writing.undo(id);
    writing.discard(id);
    await settled(writing);
  });

  it("leaves a message with its date, that goes out by itself", async () => {
    const { writing } = await start(new MemoryWriting());
    const subject = `${RUN} con fecha`;
    const id = await write(writing, ana, eva, subject);
    writing.send(id, { sendAt: new Date(Date.now() + 50_000).toISOString() });
    await settled(writing);
    expect(await inside(ana, "drafts", subject)).toHaveLength(1);
    expect(await inside(eva, "inbox", subject)).toHaveLength(0);
    writing.close();
    await new Promise((resolve) => setTimeout(resolve, 45_000));
    expect(await arrives(eva, subject)).toHaveLength(1);
    expect(await inside(ana, "sent", subject)).toHaveLength(1);
    expect(await inside(ana, "drafts", subject)).toHaveLength(0);
  });

  it("does not let one with a date go when the phone has the wrong time", async () => {
    const subject = `${RUN} con otra hora`;
    for (const minutes of [-180, -5, 5]) {
      const { writing } = await start(new MemoryWriting(), () => Date.now() + minutes * 60_000);
      const id = await write(writing, ana, eva, subject);
      writing.send(id, { sendAt: new Date(Date.now() + (minutes + 2) * 60_000).toISOString() });
      await until("the refusal", () => writing.find(id)?.sending?.stage === "refused");
      expect(writing.find(id)?.sending).toMatchObject({ code: "clock" });
      const gap = await writing.clockGap(ana.ref);
      expect(Math.abs((gap?.there.getTime() ?? 0) - Date.now())).toBeLessThan(5000);
      writing.undo(id);
      writing.discard(id);
      await settled(writing);
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    expect(await inside(eva, "inbox", subject)).toHaveLength(0);
  });

  it("does not send again what a phone that went back in time had sent, wherever its copy is by now", async () => {
    const client = store.client(ana.key)!;
    const { accountId } = ana.ref;
    for (const where of ["sent", "archive", "nowhere"]) {
      const subject = `${RUN} de vuelta ${where}`;
      const disk = new MemoryWriting();
      const { writing } = await start(disk);
      const id = await write(writing, ana, eva, subject);
      await writing.flush();
      // What was on the disk right after the press.
      let before = new Map<string, string>();
      const seal = disk.seal.bind(disk);
      disk.seal = async (path, text) => {
        await seal(path, text);
        if (text.includes('"stage":"queued"')) before = new Map(disk.held);
      };
      writing.send(id);
      await settled(writing);
      expect(await arrives(eva, subject)).toHaveLength(1);
      const [sent] = await inside(ana, "sent", subject);
      const archive = store.mailboxes(ana.key).find((one) => one.role === "archive")?.id ?? "";
      if (where === "archive") await client.call([["Email/set", { accountId, update: { [sent?.id ?? ""]: { mailboxIds: { [archive]: true } } } }, "u"]]);
      // Into Trash, and out of it.
      if (where === "nowhere") for (let times = 0; times < 2; times += 1) await destroyMessages(client, accountId, [sent?.id ?? ""]);
      expect(before.size).toBe(1);
      const old = new MemoryWriting();
      for (const [path, text] of before) old.held.set(path, text);
      const later = (await start(old)).writing;
      await until("it to find out", () => later.getState().drafts.size === 0 || later.find(id)?.sending?.stage === "refused", 60_000);
      // Without a copy anywhere nobody can say that it was this message. It is not sent again for that.
      expect(later.find(id)?.sending).toEqual(where === "nowhere" ? { stage: "refused", code: "unknownFate" } : undefined);
      later.close();
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      expect(await inside(eva, "inbox", subject)).toHaveLength(1);
    }
  });

  it("sends once what the webmail kept in its Outbox, whichever answer is lost, with two tabs at it", async () => {
    const { accountId } = ana.ref;
    const reach = store.reach(ana.ref)!;
    const boxOf = (role: string): string => store.mailboxes(ana.key).find((one) => one.role === role)?.id ?? "";
    const subject = `${RUN} en la salida`;
    const rows = new Map<string, OutboxItem>();
    for (let index = 0; index < 8; index += 1) {
      const id = `ob-${index}`;
      rows.set(id, {
        id,
        accountId,
        state: "queued",
        spec: {
          messageId: `${newName()}@example.test`,
          mailboxId: boxOf("drafts"),
          from: [{ name: null, email: ana.address }],
          to: [{ name: null, email: eva.address }],
          cc: [],
          bcc: [],
          subject: `${subject} ${index}.`,
          text: "Hola",
          attachments: [],
        },
        identityId: beginning(ana).identities[0]?.id ?? "",
        sentMailboxId: boxOf("sent"),
        queuedAt: index,
        attempts: 0,
        lastError: undefined,
        subject,
        recipients: [],
      });
    }
    /** A tab: what it does until it is closed. The answer number N does not come, and from then on it is closed. */
    const tab = async (closesAt: number): Promise<void> => {
      let answers = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        if (answers >= closesAt) throw new TypeError("closed");
        const answer = await reach.fetchImpl(input, init);
        answers += 1;
        if (answers >= closesAt) throw new TypeError("closed");
        return answer;
      };
      const client = Object.assign(Object.create(reach.client) as JmapClient, { fetchImpl });
      const { sent } = await drainOutbox(
        [...rows.values()],
        (item, save) => sendQueued(client, item, save, { unsure: "unsure", refused: "refused" }),
        (item) => {
          if (answers < closesAt) rows.set(item.id, item);
        },
      );
      if (answers < closesAt) for (const id of sent) rows.delete(id);
    };
    const reclaim = (): void => {
      for (const row of rows.values()) if (row.state !== "queued") rows.set(row.id, { ...row, state: "queued", attempts: 0 });
    };
    for (let closesAt = 1; closesAt <= 9; closesAt += 1) {
      await Promise.all([tab(closesAt), tab(closesAt + 1)]);
      reclaim();
    }
    await Promise.all([tab(Infinity), tab(Infinity)]);
    reclaim();
    await tab(Infinity);
    expect([...rows.values()].map(({ lastError }) => lastError)).toEqual([]);
    expect(await arrives(eva, subject, 8)).toHaveLength(8);
    await new Promise((resolve) => setTimeout(resolve, 12_000));
    expect(await inside(eva, "inbox", subject)).toHaveLength(8);
    expect(await inside(ana, "sent", subject)).toHaveLength(8);
    expect(await inside(ana, "drafts", subject)).toHaveLength(0);
  });

  it("is sent once although it is asked for ten times at the same moment", async () => {
    const client = store.client(ana.key)!;
    const { accountId } = ana.ref;
    const subject = `${RUN} a la vez`;
    const mailbox = store.mailboxes(ana.key).find((one) => one.role === "drafts")?.id ?? "";
    const made = await createMessage(client, accountId, {
      messageId: `${newName()}@example.test`,
      mailboxId: mailbox,
      from: [{ name: null, email: ana.address }],
      to: [{ name: null, email: eva.address }],
      cc: [],
      bcc: [],
      subject,
      text: "Hola",
      attachments: [],
    });
    if (made.kind !== "created") throw new Error("the message was not made");
    const identityId = beginning(ana).identities[0]?.id;
    // Without the condition that a client puts, as a careless one would.
    const answers = await Promise.all(
      Array.from({ length: 10 }, () =>
        client.call([["EmailSubmission/set", { accountId, create: { send: { identityId, emailId: made.emailId } } }, "s"]], [CAP_CORE, CAP_MAIL, CAP_SUBMISSION]),
      ),
    );
    const said = answers.map(({ methodResponses: [first] }) => first?.[1] as { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string; existingId?: string }> });
    const [taken, ...more] = said.flatMap(({ created }) => (created?.send === undefined ? [] : [created.send.id]));
    expect(more).toEqual([]);
    const refused = said.flatMap(({ notCreated }) => (notCreated?.send === undefined ? [] : [notCreated.send]));
    expect(refused).toHaveLength(9);
    for (const one of refused) expect(one).toMatchObject({ type: "alreadyExists", existingId: taken });
    expect(await arrives(eva, subject)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    expect(await inside(eva, "inbox", subject)).toHaveLength(1);
  });
});
