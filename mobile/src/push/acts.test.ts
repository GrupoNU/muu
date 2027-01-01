import type { Email } from "@muu/core/mail/types";
import { fetchMessageDetail } from "@muu/core/mail/api";
import { fetchSubmissions } from "@muu/core/mail/delivery";

import { SignIns } from "../accounts/signIns";
import { answer } from "../compose/quote";
import { quoteWords } from "../compose/useOpening";
import { accountKey } from "../state/accounts";
import { createTranslator } from "../i18n/useStrings";
import { PhoneMail } from "../mail/phoneMail";
import { PhoneSettingsStore } from "../settings/phoneSettings";
import type { Message } from "../test/mailServer";
import { companyMuu, KeepingPhone, MailPhone, type TestPhone } from "../test/phone";
import { APP, FakeNative, pushWorld, RELAY } from "../test/push";
import { LATE_MS } from "./acts";
import type { Act } from "./native";
import { Notices } from "./notices";
import type { NoticesPhone } from "./pusher";

const eventually = async (check: () => void | Promise<void>): Promise<void> => {
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
};

async function enter(phone: TestPhone, address: string): Promise<void> {
  const first = new SignIns(phone);
  await first.load();
  const found = await first.discover(address, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  expect(await first.signIn(found.server, address)).toMatchObject({ kind: "done" });
}

/** One process of the app: another one knows only what is on the phone. */
class Process {
  readonly signIns: SignIns;
  readonly mail: PhoneMail;
  readonly notices: Notices;
  private leave: (() => void) | undefined;

  constructor(phone: TestPhone & { notices?: NoticesPhone }, native: FakeNative) {
    this.signIns = new SignIns(phone);
    this.mail = new PhoneMail(this.signIns);
    this.notices = new Notices(this.mail, native, {
      strings: () => createTranslator(["es-AR"], true),
      settings: new PhoneSettingsStore({ read: () => null, write: () => undefined }),
      patienceMs: 1500,
    });
  }

  /** With its screens. */
  async open(): Promise<this> {
    await this.mail.load();
    this.leave = this.mail.use();
    this.mail.kept?.setFront(true);
    await this.mail.write();
    await eventually(() => {
      expect(this.mail.store.getState().list.rows.length).toBeGreaterThan(0);
    });
    return this;
  }

  kill(): void {
    this.leave?.();
    this.mail.writing.close();
    this.mail.store.close();
  }
}

describe("with the mail kept on the phone", () => {
  let world: ReturnType<typeof pushWorld>;
  let phone: MailPhone & { notices?: NoticesPhone };
  let signInId: string;
  const alive: Process[] = [];
  const run = (): Process => {
    const one = new Process(phone, world.native);
    alive.push(one);
    return one;
  };

  const act = (verb: Act["verb"], message: Message, change: Partial<Act> = {}): Act => {
    const one: Act = {
      id: `${verb} ${message.id}`,
      verb,
      signIn: signInId,
      account: "a1",
      emails: [{ id: message.id, threadId: message.thread, mailboxIds: [message.folder], receivedAt: new Date(message.second * 1000).toISOString() }],
      at: phone.now(),
      ...change,
    };
    world.native.box.set(one.id, one);
    return one;
  };
  const did = (): string[] => world.server.did.map(({ blob, what }) => `${blob} ${what}`);
  const first = (): Message => [...world.server.data.messages.values()][0]!;

  beforeEach(async () => {
    world = pushWorld(3);
    phone = new MailPhone(world.muu, world.relay as never);
    phone.notices = { native: world.native, relay: RELAY, appId: APP };
    phone.person = (url) => Promise.resolve(world.muu.signInAt(url, "ana@example.com"));
    await enter(phone, "ana@example.com");
    // Its mail is on the phone, as after any day.
    const before = await run().open();
    await eventually(() => {
      expect(world.server.requests.some((names) => names.includes("Email/changes"))).toBe(true);
    });
    signInId = before.signIns.getState().signIns[0]!.id;
    before.kill();
  });
  afterEach(() => {
    for (const one of alive.splice(0)) one.kill();
    phone.sealed.end();
  });

  it.each([
    ["archive", "Inbox to Archive"],
    ["delete", "Inbox to Trash"],
    ["read", "+$seen"],
  ] as const)("does it with the app closed: %s", async (verb, what) => {
    const message = first();
    act(verb, message);
    expect(await run().notices.work()).toBe(false);
    expect(did()).toEqual([`${message.blob} ${what}`]);
    expect(world.native.box.size).toBe(0);
    expect(world.native.said).toEqual([]);
  });

  it("does it to a message that this phone has not heard of", async () => {
    const message = world.server.add(world.server.data.folders[0]!.id, phone.now() / 1000 + 5);
    act("archive", message);
    await run().notices.work();
    expect(did()).toEqual([`${message.blob} Inbox to Archive`]);
  });

  it("does it once when the app closes between its disk and the box", async () => {
    const message = first();
    act("archive", message);
    const { native, server } = world;
    const { actDone } = native;
    native.actDone = () => new Promise(() => undefined);
    const dying = run();
    void dying.notices.work();
    await eventually(() => {
      expect(did()).toHaveLength(1);
    });
    dying.kill();
    native.actDone = actDone;
    // Somebody put it back on another device since: that is what counts.
    expect(await run().notices.work()).toBe(false);
    expect(did()).toEqual([`${message.blob} Inbox to Archive`]);
    expect(server.data.messages.get(message.id)?.folder).toBe(server.data.folders.find(({ name }) => name === "Archive")?.id);
    expect(native.box.size).toBe(0);
  });

  it("goes through the same line as what is done on the screens, in the same process", async () => {
    const [one, two] = [...world.server.data.messages.values()] as [Message, Message];
    const open = await run().open();
    act("archive", one);
    // The task of the phone and the screens, at the same time.
    const row = open.mail.store.getState().list.rows.find(({ latest }) => latest.id === two.id)!;
    await Promise.all([open.notices.work(), open.notices.acts.run(), open.mail.store.act("archive", [row]), open.notices.work()]);
    await eventually(() => {
      expect(did().sort()).toEqual([`${one.blob} Inbox to Archive`, `${two.blob} Inbox to Archive`].sort());
    });
    expect(open.mail.store.getState().list.rows.map(({ latest }) => latest.id)).not.toContain(one.id);
  });

  it("does it to one that the phone has not heard of, when what it keeps was closed for lack of memory", async () => {
    const open = await run().open();
    await eventually(() => {
      expect(open.mail.kept?.status(open.mail.store.getState().active!)?.phase).toBe("equal");
    });
    // Behind, and with another account in front of this one.
    open.mail.kept?.setFront(false);
    open.mail.kept?.letGo(new Set());
    const message = world.server.add(world.server.data.folders[0]!.id, phone.now() / 1000 + 5);
    act("archive", message);
    expect(await open.notices.work()).toBe(false);
    expect(did()).toEqual([`${message.blob} Inbox to Archive`]);
  });

  it("without a connection keeps it, and says that something waits", async () => {
    const message = first();
    act("archive", message);
    phone.online = false;
    const closed = run();
    expect(await closed.notices.work()).toBe(true);
    // It is in the database of the account, where the screens find it too.
    expect(world.native.box.size).toBe(0);
    closed.kill();
    phone.online = true;
    expect(await run().notices.work()).toBe(false);
    expect(did()).toEqual([`${message.blob} Inbox to Archive`]);
  });

  it("does nothing for an account that left", async () => {
    act("archive", first(), { signIn: "gone" });
    await run().notices.work();
    expect(did()).toEqual([]);
    expect(world.native.box.size).toBe(0);
  });

  it("does not touch the real mail while the demonstration is on the screen", async () => {
    const open = await run().open();
    open.mail.lend();
    act("archive", first());
    expect(await open.notices.acts.run()).toBe(false);
    expect(world.native.box.size).toBe(1);
    open.mail.takeBack();
    expect(await open.notices.acts.run()).toBe(true);
    await eventually(() => {
      expect(did()).toHaveLength(1);
    });
  });

  it("does nothing to another message that has its id now, after the server was restored", async () => {
    const message = first();
    act("delete", { ...message, second: message.second - 3600 });
    await run().notices.work();
    expect(did()).toEqual([]);
  });

  it("takes what is read or put away here off the notices", async () => {
    const open = await run().open();
    const [row, other] = open.mail.store.getState().list.rows;
    const stop = open.mail.store.subscribe(() => {
      open.notices.follow();
    });
    await open.mail.store.act("star", [row!]);
    expect(world.native.put).toEqual([]);
    await open.mail.store.markRead(row!.account, [row!.latest]);
    await open.mail.store.act("archive", [other!]);
    expect(world.native.put).toEqual([`a1 ${row!.latest.id}`, `a1 ${other!.latest.id}`]);
    stop();
  });

  it("knows whose a tap is, once", async () => {
    const open = await run().open();
    world.native.tapped = { signIn: signInId, account: "a1", email: "e1" };
    expect(open.notices.opening()).toMatchObject({ email: "e1", account: open.mail.store.getState().active });
    expect(open.notices.opening()).toBeUndefined();
    world.native.tapped = { signIn: "gone", account: "a1", email: "e1" };
    expect(open.notices.opening()).toBeUndefined();
  });
});

describe("an answer", () => {
  let phone: KeepingPhone & { notices?: NoticesPhone };
  let native: FakeNative;
  let address: string;
  let one: Act;
  /** What the server says of its messages. */
  let alter: (email: Email) => Email;
  const alive: Process[] = [];
  const run = (): Process => {
    const process = new Process(phone, native);
    alive.push(process);
    return process;
  };
  /** The submissions that the server has, and what each message says. */
  const sent = async (): Promise<string[]> => {
    const { mail } = await run().open();
    const { key, ref } = mail.store.getState().accounts[0]!;
    const client = mail.store.client(key)!;
    const { submissions } = await fetchSubmissions(client, ref.accountId, null);
    return Promise.all(
      submissions.map(async ({ emailId }) => {
        const { email } = await fetchMessageDetail(client, ref.accountId, emailId);
        return [email?.subject, email?.to?.[0]?.email, Object.values(email?.bodyValues ?? {}).some(({ value }) => value.includes("Voy en camino")), email?.inReplyTo !== undefined].join(" | ");
      }),
    );
  };

  beforeEach(async () => {
    alter = (email) => email;
    const muu = companyMuu(0, (data) => ({
      ...data,
      accounts: data.accounts.map((account) => ({ ...account, emails: account.emails.map((email) => new Proxy(email, { get: (it, name) => Reflect.get(name === "id" ? it : alter(it), name) as unknown })) })),
    }));
    address = `ana@${muu.options.domains[0] ?? ""}`;
    native = new FakeNative();
    phone = new KeepingPhone(muu);
    phone.notices = { native, relay: RELAY, appId: APP };
    phone.person = (url) => Promise.resolve(muu.signInAt(url, address));
    await enter(phone, address);
    const before = await run().open();
    const { signInId, accountId } = before.mail.store.getState().accounts[0]!.ref;
    const row = before.mail.store.getState().list.rows.find(({ latest }) => latest.from?.[0]?.email !== address)!;
    before.kill();
    const { id, threadId = "", mailboxIds, receivedAt } = row.latest;
    one = { id: "reply1", verb: "reply", signIn: signInId, account: accountId, text: "Voy en camino\n¡gracias!", at: Date.now(), emails: [{ id, threadId, mailboxIds: Object.keys(mailboxIds ?? {}), ...(receivedAt === undefined ? {} : { receivedAt }) }] };
    native.box.set(one.id, one);
  });
  afterEach(() => {
    for (const process of alive.splice(0)) process.kill();
  });

  it("leaves with the app closed, to who wrote, in their conversation", async () => {
    await run().notices.work();
    expect(native.said).toEqual(["reply1 sent"]);
    expect(native.box.size).toBe(0);
    const [line, ...others] = await sent();
    expect(others).toEqual([]);
    expect(line).toMatch(/^Re: .* \| \S+@\S+ \| true \| true$/);
  });

  it.each([
    ["the message asks for it to go elsewhere", (email: Email) => email, [{ name: "Turnos", email: "turnos@example.org" }]],
    ["it asks for it to go to several, with who wrote among them", (email: Email) => email, "both"],
    ["it answers a message of one's own", (email: Email) => ({ ...email, to: email.from ?? [], from: [{ name: "Ana", email: address }] }), null],
  ] as const)("does not leave when %s: the person sees first whom it goes to", async (_name, change, asked) => {
    alter = (email) => {
      const changed = change(email);
      return { ...changed, replyTo: asked === "both" ? [...(email.from ?? []), { name: null, email: "guardia@example.org" }] : asked };
    };
    const process = run();
    await process.notices.work();
    expect(native.said).toEqual(["reply1 check"]);
    expect(native.box.size).toBe(0);
    const draft = process.mail.writing.find("reply1")!;
    expect(draft).toMatchObject({ cameBack: "check", body: { text: one.text } });
    // As the button of the app would write it.
    const { account } = draft;
    const { email } = await fetchMessageDetail(process.mail.store.client(accountKey(account))!, account.accountId, one.emails[0]!.id);
    const { to } = answer(email!, false, { account, id: "x", now: 0, newId: () => "x", identities: [], ownAddresses: [address], signature: undefined }, quoteWords(createTranslator(["es-AR"], true))).draft;
    expect(draft.to).toEqual(to);
    process.kill();
    // Said once, and nothing leaves by itself.
    const again = run();
    await again.notices.work();
    expect(native.said).toEqual(["reply1 check"]);
    expect(await sent()).toEqual([]);
    // Opened, there is nothing more to say of it.
    again.mail.writing.reopen("reply1");
    await again.notices.acts.settled();
    expect(native.said).toEqual(["reply1 check", "reply1 over"]);
  });

  it("leaves when it asks for it to go to who wrote, in other letters", async () => {
    alter = (email) => ({ ...email, replyTo: (email.from ?? []).map(({ email: address }) => ({ name: "Otro", email: address.toUpperCase() })) });
    await run().notices.work();
    expect(native.said).toEqual(["reply1 sent"]);
    expect(await sent()).toHaveLength(1);
  });

  it.each(["the app goes on", "the app is closed meanwhile"])("that leaves later settles what its notice said (%s)", async (fate) => {
    const process = run();
    const { writing } = process.mail;
    const send = writing.send.bind(writing);
    jest.spyOn(writing, "send").mockImplementation((...args) => {
      phone.online = false;
      return send(...args);
    });
    await process.notices.work();
    expect(native.said).toEqual(["reply1 waiting"]);
    expect(native.box.size).toBe(0);
    if (fate !== "the app goes on") process.kill();
    phone.online = true;
    if (fate === "the app goes on") writing.resume();
    else await run().open();
    await eventually(() => {
      expect(native.said).toEqual(["reply1 waiting", "reply1 sent"]);
    });
    expect(await sent()).toHaveLength(1);
  });

  it.each([["waited too long", -LATE_MS - 60_000], ["has an hour that nobody can believe", LATE_MS + 60_000]])("that %s does not leave: it is a draft, and it is told", async (_name, gap) => {
    native.box.set(one.id, { ...one, at: Date.now() + gap });
    // And until its account can be asked nobody says that it will leave.
    phone.online = false;
    expect(await run().notices.work()).toBe(true);
    expect(native.said).toEqual([]);
    phone.online = true;
    const process = run();
    await process.notices.work();
    expect(native.said).toEqual(["reply1 late"]);
    expect(native.box.size).toBe(0);
    const draft = process.mail.writing.find("reply1");
    expect(draft?.body.text).toBe(one.text);
    expect(draft?.to).toHaveLength(1);
    // The list says it until somebody opens it.
    expect(draft?.cameBack).toBe("late");
    process.kill();
    const again = run();
    await again.notices.work();
    expect(again.mail.writing.find("reply1")?.cameBack).toBe("late");
    expect(native.said).toEqual(["reply1 late"]);
    expect(await sent()).toEqual([]);
  });

  it("has until then to leave, also once it is in the line of the app", async () => {
    const process = run();
    const send = jest.spyOn(process.mail.writing, "send");
    await process.notices.work();
    expect(send).toHaveBeenCalledWith("reply1", { seed: "reply1", until: one.at + LATE_MS });
  });

  it("leaves once when the app closes before the box knows", async () => {
    const { actDone } = native;
    native.actDone = () => new Promise(() => undefined);
    const dying = run();
    void dying.notices.work();
    await eventually(() => {
      expect(dying.mail.writing.find("reply1")?.sending?.stage).toBe("submitted");
    });
    dying.kill();
    native.actDone = actDone;
    await run().notices.work();
    expect(native.box.size).toBe(0);
    expect(await sent()).toHaveLength(1);
  });

  it("leaves once also when the phone forgot that it was sent", async () => {
    const { actDone } = native;
    native.actDone = () => new Promise(() => undefined);
    const dying = run();
    void dying.notices.work();
    await eventually(() => {
      expect(dying.mail.writing.find("reply1")?.sending?.stage).toBe("submitted");
    });
    const draft = dying.mail.writing.find("reply1")!;
    await dying.signIns.drafts?.remove(draft);
    dying.kill();
    native.actDone = actDone;
    await run().notices.work();
    expect(await sent()).toHaveLength(1);
  });

  it("without a connection stays in the box, and its notice says so", async () => {
    phone.online = false;
    expect(await run().notices.work()).toBe(true);
    expect(native.said).toEqual(["reply1 waiting"]);
    expect(native.box.size).toBe(1);
    phone.online = true;
    await run().notices.work();
    expect(native.said).toEqual(["reply1 waiting", "reply1 sent"]);
    expect(await sent()).toHaveLength(1);
  });

  it("to a message that is not there any more is a draft, and nothing is lost", async () => {
    native.box.set(one.id, { ...one, emails: [{ ...one.emails[0]!, receivedAt: "2020-01-01T00:00:00Z" }] });
    const process = run();
    await process.notices.work();
    expect(native.said).toEqual(["reply1 failed"]);
    expect(native.box.size).toBe(0);
    expect(process.mail.writing.find("reply1")?.body.text).toBe(one.text);
    expect(await sent()).toEqual([]);
  });
});
