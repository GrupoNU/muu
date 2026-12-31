import { ApiError } from "@muu/core/api/errors";
import { wishesFor, type Verb, type Wish } from "@muu/core/mail/wishes";

import { ActingServer, SNOOZED } from "../test/actingServer";
import { keyOf, ActingPhone, START, turn } from "../test/actingPhone";
import type { WishesStatus } from "../store/wishes";
import type { Row } from "./rows";
import type { Acted, MailSource, Outcome } from "./source";
import { INBOX, mailboxOf, type View } from "./view";

const STORED: Outcome = { refused: [], missed: [], folderGone: false, lost: false };

const phones: ActingPhone[] = [];
afterEach(async () => {
  for (const phone of phones.splice(0)) await phone.close();
});

function serverWith(count: number): ActingServer {
  const server = new ActingServer();
  server.now = () => START;
  const inbox = server.folder("Inbox", "inbox");
  server.folder("Archive", "archive");
  server.folder("Trash", "trash");
  server.folder("Spam", "junk");
  server.folder("Works");
  for (let n = 0; n < count; n += 1) server.add(inbox, START / 1000 - n);
  return server;
}

/** The app with one account that has everything on the phone. */
class Desk {
  source!: MailSource;
  private constructor(
    readonly phone: ActingPhone,
    readonly server: ActingServer,
  ) {}

  static async open(count = 3, server = serverWith(count)): Promise<Desk> {
    const desk = new Desk(new ActingPhone(["ana"]), server);
    phones.push(desk.phone);
    await desk.phone.start();
    desk.source = await desk.phone.keep("ana", server);
    await desk.phone.equal("ana");
    return desk;
  }

  async restart(isOnline = true): Promise<void> {
    await this.phone.restart();
    this.source = await this.phone.keep("ana", this.server, isOnline);
  }

  offline(): void {
    this.server.fault = () => "before";
  }
  online(): void {
    this.server.fault = () => undefined;
    this.phone.mails.networkChanged();
  }

  folder(name: string): string {
    return this.server.data.folders.find((folder) => folder.name === name)?.id ?? "none";
  }

  view(name: string): View {
    return name === "Inbox" ? INBOX : { kind: "mailbox", mailboxId: this.folder(name) };
  }

  async rows(name: string): Promise<readonly Row[]> {
    return (await this.source.page(this.view(name), undefined, 99)).rows;
  }

  /** The subjects of a folder, as the screen has them. */
  async list(name: string): Promise<readonly (string | null | undefined)[]> {
    return (await this.rows(name)).map(({ latest }) => latest.blobId);
  }

  there(name: string): readonly string[] {
    return this.server.live().filter(({ folder }) => folder === this.folder(name)).sort((a, b) => b.second - a.second).map(({ blob }) => blob);
  }

  wishes(verb: Verb, row: Row, view = "Inbox"): readonly Wish[] {
    const mailboxes = this.server.mailboxes();
    return wishesFor(verb, row, { mailboxes, shown: mailboxOf(this.view(view), mailboxes)?.id, snoozed: mailboxes.find(({ name }) => name === SNOOZED)?.id });
  }

  act(verb: Verb, row: Row, view = "Inbox"): Acted {
    return this.source.act(this.wishes(verb, row, view), row.messages);
  }
}

const TOMORROW = new Date(START + 86_400_000).toISOString();

it("without a connection it is stored, on the screen at once, and sent once when there is one", async () => {
  const desk = await Desk.open();
  const [a, b, c] = await desk.rows("Inbox");
  desk.offline();
  expect(await desk.act({ kind: "archive" }, a!).settled).toEqual(STORED);
  await desk.act({ kind: "delete" }, b!).settled;
  await desk.act({ kind: "star" }, c!).settled;
  const screen = async (): Promise<unknown> => [await desk.list("Inbox"), await desk.list("Archive"), await desk.list("Trash"), (await desk.rows("Inbox"))[0]?.latest.keywords];
  const expected = [[c!.latest.blobId], [a!.latest.blobId], [b!.latest.blobId], { $flagged: true }];
  expect(await screen()).toEqual(expected);
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.waiting === 3);
  expect(desk.server.did).toEqual([]);

  // The app is closed, and opens where there is still no network.
  await desk.restart(false);
  expect(await screen()).toEqual(expected);
  desk.online();
  await desk.phone.equal("ana");
  expect(await screen()).toEqual(expected);
  expect(desk.server.did.map(({ what }) => what)).toEqual(["Inbox to Archive", "Inbox to Trash", "+$flagged"]);
  expect([desk.phone.actions("ana"), desk.phone.mails.waiting(keyOf("ana"))]).toEqual([[], { waiting: 0, unsent: 0, trouble: undefined, held: undefined, wrong: [] }]);
});

it("undoing what never left leaves no trace: nothing is asked for", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.offline();
  // The first one is on its way, and does not get there.
  const read = desk.act({ kind: "markRead" }, a!);
  await read.settled;
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.trouble === "network");
  const { id, settled } = desk.act({ kind: "archive" }, a!);
  await settled;
  expect(await desk.source.undo(id)).toEqual(STORED);
  expect(await desk.list("Inbox")).toHaveLength(3);
  expect(desk.phone.actions("ana")).toHaveLength(1);
  desk.online();
  await desk.phone.equal("ana");
  expect(desk.server.did.map(({ what }) => what)).toEqual(["+$seen"]);
  // Twice is not twice.
  expect((await desk.source.undo(id))?.refused).toHaveLength(1);
});

it.each([
  ["was answered", (): void => undefined, false],
  ["lost its answer", (desk: Desk): void => {
    desk.server.spoil = (name, args) => {
      if (name === "Email/set") throw new ApiError("network", "lost");
      return [name, args];
    };
  }, false],
  ["was answered long ago", (): void => undefined, true],
])("undoing what %s puts back what the person saw", async (_name, spoil, isOver) => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  spoil(desk);
  const { id } = desk.act({ kind: "archive" }, a!);
  await turn(() => desk.server.did.length === 1);
  if (isOver) await desk.phone.equal("ana");
  await desk.source.undo(id);
  expect(await desk.list("Inbox")).toHaveLength(3);
  desk.server.spoil = (name, args) => [name, args];
  desk.online();
  await desk.phone.equal("ana");
  expect([desk.there("Archive"), await desk.list("Inbox"), desk.server.did.length]).toEqual([[], desk.there("Inbox"), 2]);
});

it.each([["before the phone hears of it", false], ["after it looked at everything", true]])("undoing in another epoch, %s, puts the same message back", async (_name, isHeard) => {
  const desk = await Desk.open(4);
  const [a] = await desk.rows("Inbox");
  const { id } = desk.act({ kind: "archive" }, a!);
  await desk.phone.equal("ana");
  desk.server.refill();
  if (isHeard) {
    await desk.source.heed?.();
    await desk.phone.equal("ana");
  }
  expect(await desk.source.undo(id)).toEqual(STORED);
  await desk.phone.equal("ana");
  expect([desk.there("Archive"), desk.there("Inbox").length, desk.phone.reports]).toEqual([[], 4, []]);
  expect(await desk.list("Inbox")).toEqual(desk.there("Inbox"));
});

it("an offer of before the account closed does not undo what was done after it opened", async () => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  const { id, settled } = desk.act({ kind: "archive" }, a!);
  await settled;
  await desk.phone.equal("ana");
  // Its server did not list it for a moment.
  desk.phone.mails.close("ana");
  desk.source = await desk.phone.keep("ana", desk.server);
  await desk.act({ kind: "star" }, b!).settled;
  expect((await desk.source.undo(id))?.refused).toHaveLength(1);
  await desk.phone.equal("ana");
  expect([desk.there("Archive"), (await desk.rows("Inbox"))[0]?.latest.keywords]).toEqual([[a!.latest.blobId], { $flagged: true }]);
});

it("undoing what its server could not do yet, and calls by another id by now, is on the screen at once", async () => {
  const desk = await Desk.open(4);
  const [a] = await desk.rows("Inbox");
  desk.offline();
  const { id, settled } = desk.act({ kind: "archive" }, a!);
  await settled;
  desk.server.refill();
  desk.server.refuses = () => ({ type: "serverFail" });
  desk.online();
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.trouble === "busy" && desk.phone.mails.status(keyOf("ana"))?.phase === "equal" && desk.phone.actions("ana")[0]?.asked !== null);
  expect(await desk.list("Archive")).toEqual([a!.latest.blobId]);
  await desk.source.undo(id);
  expect([await desk.list("Archive"), await desk.list("Inbox")]).toEqual([[], desk.there("Inbox")]);
  desk.server.refuses = () => undefined;
  await desk.phone.equal("ana");
  expect([desk.there("Archive"), desk.phone.reports]).toEqual([[], []]);
});

it("undoing a snooze whose folder nobody has heard of brings it back", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  // It was done, and nobody heard.
  desk.server.spoil = (name, args) => {
    if (name === "Snooze/set") throw new ApiError("network", "lost");
    return [name, args];
  };
  const { id, reversible } = desk.act({ kind: "snooze", until: TOMORROW }, a!);
  await turn(() => desk.server.did.length === 1);
  expect(reversible).toBe(true);
  expect(await desk.list("Inbox")).toHaveLength(2);
  await desk.source.undo(id);
  expect(await desk.list("Inbox")).toHaveLength(3);
  desk.server.spoil = (name, args) => [name, args];
  desk.online();
  await desk.phone.equal("ana");
  expect([desk.there(SNOOZED), desk.there("Inbox").length]).toEqual([[], 3]);
});

it("a snooze whose hour came before there was a connection is not asked for, and the message is in the Inbox", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "snooze", until: new Date(START + 60_000).toISOString() }, a!).settled;
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.trouble === "network");
  expect(await desk.list("Inbox")).toHaveLength(2);
  desk.phone.now += 120_000;
  expect(await desk.list("Inbox")).toHaveLength(3);
  desk.online();
  await desk.phone.equal("ana");
  expect(desk.server.did).toEqual([]);
});

it("what another device moved meanwhile stays there, and what it deleted is gone: nobody is told", async () => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, a!).settled;
  await desk.act({ kind: "archive" }, b!).settled;
  desk.server.change((touch) => {
    const [one, other] = [desk.server.data.messages.get(a!.latest.id)!, desk.server.data.messages.get(b!.latest.id)!];
    one.folder = desk.folder("Works");
    other.isDead = true;
    touch(one);
    touch(other);
  });
  desk.online();
  await desk.phone.equal("ana");
  await desk.source.heed?.();
  expect([await desk.list("Works"), await desk.list("Archive"), desk.phone.reports, desk.server.did]).toEqual([[a!.latest.blobId], [], [], []]);
});

it("a folder that is not there any more: the message is where it was, and it is said once", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.offline();
  const { id, settled } = desk.act({ kind: "move", to: desk.folder("Works") }, a!);
  await settled;
  desk.server.deleteFolder(desk.folder("Works"));
  desk.online();
  await desk.phone.equal("ana");
  expect(await desk.list("Inbox")).toHaveLength(3);
  expect(desk.phone.reports).toEqual([{ refused: 1, done: 0, folderGone: true, unknown: false, undoing: false, nothingOf: [id] }]);
  await desk.restart();
  await desk.phone.equal("ana");
  expect(desk.phone.reports).toHaveLength(1);
});

it("a refusal that nobody was told of is told when the app opens again", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.server.refuses = () => ({ type: "forbidden" });
  // Closed as soon as it is written that it was refused.
  desk.phone.kill = () => (desk.phone.actions("ana").some(({ asked }) => asked !== null) ? "after" : undefined);
  await desk.act({ kind: "archive" }, a!).settled;
  await turn(() => desk.phone.isDead);
  desk.phone.kill = () => undefined;
  expect(desk.phone.reports).toEqual([]);
  await desk.restart();
  await desk.phone.equal("ana");
  // Not in a bar, that goes by itself: it is there until the person says that they saw it.
  expect([desk.phone.reports, wrong(desk)]).toEqual([[], [{ kind: "refused", undoing: false, messages: 1, at: START }]]);
  expect(await desk.list("Inbox")).toHaveLength(3);
});

const wrong = (desk: Desk): WishesStatus["wrong"] | undefined => desk.phone.mails.waiting(keyOf("ana"))?.wrong;

it("what did not go well stays on the disk until the person saw it, each thing apart", async () => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  desk.server.refuses = () => ({ type: "forbidden" });
  await desk.act({ kind: "archive" }, a!).settled;
  // Out of the app at once.
  desk.phone.mails.setFront(false);
  await turn(() => desk.phone.reports.length === 1);
  desk.phone.mails.setFront(true);
  await desk.phone.equal("ana");
  const works = desk.folder("Works");
  desk.offline();
  await desk.act({ kind: "move", to: works }, b!).settled;
  desk.server.refuses = () => undefined;
  desk.server.deleteFolder(works);
  desk.online();
  await desk.phone.equal("ana");
  const said = [{ kind: "refused", undoing: false, messages: 1, at: START }, { kind: "folderGone", undoing: false, messages: 1, at: START }];
  await desk.restart();
  await desk.phone.equal("ana");
  expect(wrong(desk)).toEqual(said);
  // One more of the same while the first one was on the screen: that one was not seen.
  const seen = wrong(desk)![0]!;
  desk.server.refuses = () => ({ type: "forbidden" });
  await desk.act({ kind: "archive" }, a!).settled;
  await turn(() => wrong(desk)?.[0]?.messages === 2);
  await desk.phone.mails.saw(keyOf("ana"), seen);
  expect(wrong(desk)).toEqual(said);
  for (const one of said) await desk.phone.mails.saw(keyOf("ana"), one as typeof seen);
  await desk.restart();
  await desk.phone.equal("ana");
  expect(wrong(desk)).toEqual([]);
});

it("a server that stops keeping its word: what waits is not sent, and it is said that it waits", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, a!).settled;
  desk.server.fault = () => undefined;
  const session = desk.server.session.bind(desk.server);
  desk.server.session = async () => ({ ...(await session()), capabilities: {} });
  await desk.restart();
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.waiting === 1);
  expect([desk.server.did, desk.phone.mails.waiting(keyOf("ana"))]).toMatchObject([[], { unsent: 1, trouble: "server" }]);
  // It does again.
  desk.server.session = session;
  desk.source = await desk.phone.keep("ana", desk.server);
  await desk.phone.equal("ana");
  expect(desk.there("Archive")).toHaveLength(1);
});

it("a server that cannot now is asked again, each time less, and is not a refusal", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  let asked = 0;
  desk.server.refuses = () => ((asked += 1) <= 3 ? { type: "serverFail" } : undefined);
  await desk.act({ kind: "archive" }, a!).settled;
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.trouble === "busy");
  expect([asked, await desk.list("Inbox")]).toEqual([1, desk.there("Inbox").slice(1)]);
  await desk.phone.equal("ana");
  expect([desk.there("Archive").length, desk.phone.reports]).toEqual([1, []]);
});

it("minutes without a network do not count as a server that cannot", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, a!).settled;
  for (let n = 0; n < 12; n += 1) {
    await desk.phone.pass(61_000);
    for (let turns = 0; turns < 8; turns += 1) await turn();
  }
  let asked = 0;
  desk.server.refuses = () => ((asked += 1) === 1 ? { type: "serverFail" } : undefined);
  desk.online();
  await desk.phone.equal("ana");
  expect([desk.there("Archive"), asked, desk.phone.reports]).toEqual([[a!.latest.blobId], 2, []]);
});

it("only what the server could not do is asked for again: the rest was done, and stays as others leave it", async () => {
  const desk = await Desk.open();
  const rows = await desk.rows("Inbox");
  const [a, b, c] = rows.map(({ latest }) => latest);
  let isBusy = true;
  desk.server.refuses = ({ blob }) => (blob === b!.blobId && isBusy ? { type: "serverFail" } : undefined);
  const wish: Wish = { kind: "move", ids: [a!.id, b!.id, c!.id], from: desk.folder("Inbox"), to: desk.folder("Archive") };
  await desk.source.act([wish], [a!, b!, c!]).settled;
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.trouble === "busy");
  expect([await desk.list("Inbox"), desk.phone.mails.waiting(keyOf("ana"))?.waiting]).toEqual([[], 1]);
  // Somebody brings one back, and the app closes meanwhile.
  desk.server.change((touch) => {
    const message = desk.server.data.messages.get(a!.id)!;
    message.folder = desk.folder("Inbox");
    touch(message);
  });
  await desk.restart();
  await desk.phone.pass(61_000);
  isBusy = false;
  await desk.phone.equal("ana");
  expect([desk.there("Inbox"), await desk.list("Inbox"), desk.phone.reports]).toEqual([[a!.blobId], [a!.blobId], []]);
  expect(desk.server.did).toHaveLength(3);
});

it("a row that was read before the server gave everything another id is still that message", async () => {
  const desk = await Desk.open(4);
  const [a, b] = await desk.rows("Inbox");
  const [archive, star] = [desk.wishes({ kind: "archive" }, a!), desk.wishes({ kind: "star" }, b!)];
  desk.server.refill();
  await desk.source.heed?.();
  await desk.phone.equal("ana");
  // The reader was open on it all the time.
  await desk.source.act(archive, a!.messages).settled;
  await desk.source.act(star, b!.messages).settled;
  await desk.phone.equal("ana");
  expect([desk.there("Archive"), desk.phone.reports, desk.server.live().find(({ blob }) => blob === b!.latest.blobId)?.keywords]).toEqual([[a!.latest.blobId], [], { $flagged: true }]);
});

it("erasing for good is never stored: it asks for a connection, and for the mail to be where the person saw it", async () => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  desk.offline();
  for (const row of [a!, b!]) await desk.act({ kind: "delete" }, row).settled;
  const [x, y] = await desk.rows("Trash");
  const erase = desk.wishes({ kind: "delete" }, x!, "Trash");
  expect(erase).toEqual([{ kind: "erase", ids: [x!.latest.id] }]);
  const waiting = desk.phone.actions("ana").length;
  // Not even its own deletion got there.
  expect(await desk.source.act(erase, x!.messages).settled).toEqual({ ...STORED, refused: [x!.latest.id] });
  expect(desk.phone.actions("ana")).toHaveLength(waiting);

  desk.online();
  // With everything that was done before it.
  expect(await desk.source.act(erase, x!.messages).settled).toEqual(STORED);
  expect(await desk.list("Trash")).toEqual([y!.latest.blobId]);
  expect(desk.there("Trash")).toEqual([y!.latest.blobId]);
  // Another device rescued the other one.
  await desk.phone.equal("ana");
  desk.server.change((touch) => {
    const message = desk.server.data.messages.get(y!.latest.id)!;
    message.folder = desk.folder("Inbox");
    touch(message);
  });
  const outcome = await desk.source.act(desk.wishes({ kind: "delete" }, y!, "Trash"), y!.messages).settled;
  expect([outcome.missed, desk.there("Inbox")]).toEqual([[y!.latest.id], expect.arrayContaining([y!.latest.blobId])]);
  expect(desk.server.did.filter(({ what }) => what.includes("eras"))).toHaveLength(1);
});

it("a wish waits for the look at everything of another epoch, and then finds its message and its folders", async () => {
  const desk = await Desk.open(5);
  const [a, b] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "move", to: desk.folder("Works") }, a!).settled;
  await desk.act({ kind: "star" }, b!).settled;
  await desk.act({ kind: "mute" }, b!).settled;
  // The same mail, and every id is of something else.
  desk.server.refill();
  expect(desk.server.data.messages.has(a!.latest.id)).toBe(false);
  desk.online();
  await desk.restart();
  await desk.phone.equal("ana");
  expect([desk.there("Works"), desk.phone.reports]).toEqual([[a!.latest.blobId], []]);
  const starred = desk.server.live().filter(({ keywords }) => keywords.$flagged);
  expect(starred.map(({ blob }) => blob)).toEqual([b!.latest.blobId]);
  expect([...desk.server.muted]).toEqual([starred[0]!.thread]);
});

it("nothing leaves before asking which epoch it is, since the app started", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, a!).settled;
  await desk.phone.close();
  desk.server.fault = () => undefined;
  const { sessions } = desk.server;
  let known: number | undefined;
  desk.server.between = (name) => {
    if (name === "Email/set") known ??= desk.server.sessions - sessions;
  };
  const session = desk.server.session.bind(desk.server);
  desk.server.session = async () => {
    for (let n = 0; n < 40; n += 1) await turn();
    return session();
  };
  await desk.phone.start();
  desk.source = await desk.phone.keep("ana", desk.server, false);
  await desk.phone.equal("ana");
  expect(known).toBeGreaterThan(0);
});

it("what was done just before leaving the app leaves too, also when nobody knew the epoch yet", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.phone.mails.setFront(false);
  desk.phone.mails.setFront(true);
  const session = desk.server.session.bind(desk.server);
  desk.server.session = async () => {
    for (let n = 0; n < 20; n += 1) await turn();
    return session();
  };
  await desk.act({ kind: "archive" }, a!).settled;
  desk.phone.mails.setFront(false);
  await turn(() => desk.there("Archive").length === 1);
  expect(desk.phone.reports).toEqual([]);
});

it("two things done to one message find it again in another epoch, the second where the first left it", async () => {
  const desk = await Desk.open(4);
  const [a] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, a!).settled;
  const [again] = await desk.rows("Archive");
  await desk.act({ kind: "move", to: desk.folder("Works") }, again!, "Archive").settled;
  desk.server.refill();
  // No round brings the first to the copy before the second leaves.
  desk.server.spoil = (name, args) => {
    if (name === "Email/changes" && desk.server.did.length === 1) throw new ApiError("network", "lost");
    return [name, args];
  };
  desk.online();
  await desk.phone.equal("ana");
  expect([desk.there("Works"), desk.phone.reports]).toEqual([[a!.latest.blobId], []]);
});

it("what was answered stays on the screen while the phone looks at everything again: a round then does not bring it", async () => {
  const desk = await Desk.open(60);
  const [a] = await desk.rows("Inbox");
  await desk.act({ kind: "star" }, a!).settled;
  await turn(() => desk.server.did.length === 1);
  // Before a round has it, the epoch changes, and the look stops half way.
  desk.server.renew();
  desk.server.spoil = (name, args) => {
    if (name === "Email/query") throw new ApiError("network", "lost");
    return [name, args];
  };
  await desk.source.heed?.();
  for (let n = 0; n < 60; n += 1) await turn();
  expect(desk.phone.mails.status(keyOf("ana"))?.phase).toBe("checking");
  desk.offline();
  expect((await desk.rows("Inbox"))[0]?.latest.keywords).toEqual({ $flagged: true });
});

it("a copy of a message in another folder is another message, whatever its bytes", async () => {
  const desk = await Desk.open(3);
  const { server } = desk;
  const [a] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "star" }, a!).settled;
  server.change((touch) => {
    const one = server.data.messages.get(a!.latest.id)!;
    one.isDead = true;
    touch(one);
    server.add(desk.folder("Archive"), one.second, { blob: one.blob });
  });
  server.refill();
  desk.online();
  await desk.phone.equal("ana");
  expect([server.did, desk.phone.reports.length]).toEqual([[], 1]);
});

it("while the copy is not whole again, not having found a message says nothing of it", async () => {
  const desk = await Desk.open(400);
  const row = (await desk.source.page(INBOX, undefined, 999)).rows.at(-1)!;
  desk.offline();
  await desk.act({ kind: "archive" }, row).settled;
  // The copy was damaged, and the server filled again.
  await desk.phone.keeper.eraseMail("ana", "a1");
  desk.server.refill();
  let queries = 0;
  desk.server.spoil = (name, args) => {
    if (name === "Email/query" && (queries += 1) === 2) throw new ApiError("network", "lost");
    return [name, args];
  };
  desk.online();
  await desk.phone.equal("ana");
  expect([desk.there("Archive"), desk.phone.reports]).toEqual([[row.latest.blobId], []]);
});

it("in another epoch, what is not there any more is let go and said, and nothing is done to another message", async () => {
  const desk = await Desk.open(5);
  const { server } = desk;
  const backup = server.copy();
  server.change(() => server.add(desk.folder("Inbox"), START / 1000 + 5));
  await turn(() => true);
  void desk.source.heed?.();
  await turn(() => desk.phone.heard.length > 1);
  const [arrived, b] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "delete" }, arrived!).settled;
  await desk.act({ kind: "move", to: desk.folder("Works") }, b!).settled;
  // Somebody put yesterday's back, without the message and with that folder under another name.
  server.restore(backup);
  server.data.folders.find(({ name }) => name === "Works")!.name = "Other";
  desk.online();
  await desk.phone.equal("ana");
  expect(server.did).toEqual([]);
  expect(desk.phone.reports.reduce((sum, { refused }) => sum + refused, 0)).toBeGreaterThan(0);
  expect(desk.phone.reports.some(({ folderGone }) => folderGone)).toBe(true);
  expect(await desk.list("Inbox")).toEqual(desk.there("Inbox"));
});

it("does not trust an id whose bytes are others, also when the epoch did not say it", async () => {
  const desk = await Desk.open(3);
  const [a] = await desk.rows("Inbox");
  desk.offline();
  // The list is from before what the phone has now of that id.
  await desk.source.act(desk.wishes({ kind: "archive" }, a!), a!.messages.map((email) => ({ ...email, blobId: "another" }))).settled;
  desk.online();
  await desk.phone.equal("ana");
  expect([desk.server.did, desk.phone.reports.length]).toEqual([[], 1]);
});

it("what another sign-in left waits for the person to say it, and never leaves by itself", async () => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, a!).settled;
  await desk.act({ kind: "archive" }, b!).settled;
  await desk.phone.close();
  // The same person entered again, and the new sign-in took the store.
  desk.phone.owners = desk.phone.owners.map((owner) => ({ ...owner, id: "ana2" }));
  await desk.phone.start();
  desk.server.fault = () => undefined;
  const source = (desk.source = await desk.phone.keep("ana2", desk.server));
  const status = (): unknown => desk.phone.mails.waiting(keyOf("ana2"))?.held;
  await desk.phone.equal("ana2");
  expect([status(), desk.server.did, (await source.page(INBOX, undefined, 9)).rows.length]).toEqual([{ messages: 2, since: START }, [], 3]);
  await desk.phone.mails.settleHeld(keyOf("ana2"), true);
  await desk.phone.equal("ana2");
  expect([status(), desk.there("Archive").length]).toEqual([undefined, 2]);
});

it("after thirty days it is not sent without asking, and it can be let go", async () => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, a!).settled;
  desk.phone.now += 31 * 86_400_000;
  await desk.act({ kind: "star" }, b!).settled;
  desk.online();
  await desk.phone.equal("ana");
  expect([desk.server.did.map(({ what }) => what).join(), await desk.list("Inbox")]).toEqual(["+$flagged", desk.there("Inbox")]);
  await desk.phone.mails.settleHeld(keyOf("ana"), false);
  await desk.phone.equal("ana");
  expect(desk.there("Archive")).toEqual([]);
});

it.each([
  ["an order erases everything", async (phone: ActingPhone) => {
    const [owner] = phone.owners;
    const erasure = await phone.keeper.order(owner!, "wipe");
    phone.owners = [];
    await phone.keeper.carryOut(erasure);
  }],
  ["the session ends", (phone: ActingPhone) => {
    phone.owners = phone.owners.map((one) => ({ ...one, ended: true }));
    return phone.keeper.ended("ana");
  }],
])("%s with something on its way: an answer that comes later writes nothing, and nothing else leaves", async (name, end) => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  let go = (): void => undefined;
  desk.server.isDeaf = true;
  desk.server.before = () => new Promise((resolve) => (go = resolve));
  await desk.act({ kind: "archive" }, a!).settled;
  await desk.act({ kind: "delete" }, b!).settled;
  await turn(() => desk.phone.actions("ana").some(({ asked }) => asked !== null));
  const [{ store } = { store: "" }] = desk.phone.owners;
  await end(desk.phone);
  const { writes } = desk.phone;
  desk.server.before = () => Promise.resolve();
  go();
  for (let n = 0; n < 40; n += 1) await turn();
  expect([desk.phone.writes, desk.server.did.length <= 1, desk.phone.databases.open]).toEqual([writes, true, 0]);
  expect((await desk.act({ kind: "archive" }, b!).settled).refused).toHaveLength(1);
  // The work is the person's: only an order takes it.
  expect(desk.phone.stores.held.has(store!)).toBe(name === "the session ends");
});

it("a full disk: without a connection it is said that nothing was done, and nothing is", async () => {
  const desk = await Desk.open();
  const [a] = await desk.rows("Inbox");
  desk.offline();
  desk.phone.databases.before = () => Promise.reject(new ApiError("unknown", "no room"));
  expect((await desk.act({ kind: "archive" }, a!).settled).refused).toEqual([a!.latest.id]);
  desk.phone.databases.before = () => Promise.resolve();
  desk.online();
  await desk.phone.equal("ana");
  expect([await desk.list("Inbox"), desk.server.did]).toEqual([desk.there("Inbox"), []]);
});

it("a full disk: with one it is asked for at once, taken back too, and never before what waits of the same message", async () => {
  const desk = await Desk.open();
  const [a, b] = await desk.rows("Inbox");
  desk.offline();
  await desk.act({ kind: "archive" }, b!).settled;
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.trouble === "network");
  desk.server.fault = () => undefined;
  desk.phone.databases.before = () => Promise.reject(new ApiError("unknown", "no room"));
  const { id, settled } = desk.act({ kind: "star" }, a!);
  expect(await settled).toEqual(STORED);
  expect(await desk.source.undo(id)).toEqual(STORED);
  // What waits of this one cannot leave: it would come after, and win.
  expect((await desk.act({ kind: "delete" }, b!).settled).refused).toEqual([b!.latest.id]);
  expect(desk.server.did).toEqual([{ blob: a!.latest.blobId, what: "+$flagged" }, { blob: a!.latest.blobId, what: "-$flagged" }]);
  desk.phone.databases.before = () => Promise.resolve();
  desk.online();
  await desk.phone.equal("ana");
  expect(desk.server.did.at(-1)).toEqual({ blob: b!.latest.blobId, what: "Inbox to Archive" });
  expect(desk.server.did).toHaveLength(3);
});

it("what goes together is one request, and what was done in between keeps its place", async () => {
  const desk = await Desk.open(6);
  const rows = await desk.rows("Inbox");
  desk.offline();
  for (const row of rows.slice(0, 3)) await desk.act({ kind: "archive" }, row).settled;
  await desk.act({ kind: "star" }, rows[4]!).settled;
  await desk.act({ kind: "archive" }, rows[3]!).settled;
  await turn(() => desk.phone.mails.waiting(keyOf("ana"))?.trouble === "network");
  desk.server.requests = [];
  desk.online();
  await desk.phone.equal("ana");
  expect(desk.server.requests.filter(([name]) => name === "Email/set")).toHaveLength(3);
  expect(desk.there("Archive")).toHaveLength(4);
});

describe("what is held until the person says it", () => {
  const MONTH = 31 * 86_400_000;

  it("is something that was done before, for erasing the same message for good", async () => {
    const desk = await Desk.open();
    const [a, b] = await desk.rows("Inbox");
    for (const row of [a!, b!]) await desk.act({ kind: "delete" }, row).settled;
    await desk.phone.equal("ana");
    const rows = await desk.rows("Trash");
    desk.offline();
    // Out of Trash, and it never got there.
    await desk.act({ kind: "move", to: desk.folder("Inbox") }, rows[0]!, "Trash").settled;
    desk.phone.now += MONTH;
    desk.online();
    await desk.phone.equal("ana");
    const erase = (row: Row): Promise<Outcome> => desk.source.act(desk.wishes({ kind: "delete" }, row, "Trash"), row.messages).settled;
    expect((await erase(rows[0]!)).refused).toEqual([rows[0]!.latest.id]);
    expect((await erase(rows[1]!)).refused).toEqual([]);
    expect(desk.there("Trash")).toEqual([rows[0]!.latest.blobId]);
  });

  it("does not win over what was done to the same message after it, whenever it leaves", async () => {
    const desk = await Desk.open();
    const [a, b, c] = await desk.rows("Inbox");
    desk.offline();
    await desk.act({ kind: "star" }, a!).settled;
    await desk.act({ kind: "star" }, b!).settled;
    await desk.act({ kind: "archive" }, b!).settled;
    desk.phone.now += MONTH - 86_400_000 * 5;
    // Before the first ones are held, and it waits as they do.
    const starred = await desk.rows("Inbox");
    await desk.act({ kind: "unstar" }, starred.find(({ latest }) => latest.id === a!.latest.id)!).settled;
    desk.phone.now += 86_400_000 * 5;
    desk.online();
    await desk.phone.equal("ana");
    // And after it.
    await desk.act({ kind: "move", to: desk.folder("Works") }, b!).settled;
    await desk.act({ kind: "archive" }, c!).settled;
    await desk.phone.equal("ana");
    expect(desk.phone.mails.waiting(keyOf("ana"))?.held?.messages).toBe(1);
    await desk.phone.mails.settleHeld(keyOf("ana"), true);
    await desk.phone.equal("ana");
    const keywords = (row: Row): unknown => desk.server.live().find(({ blob }) => blob === row.latest.blobId)?.keywords;
    expect([keywords(a!), keywords(b!), desk.there("Works")]).toEqual([{}, { $flagged: true }, [b!.latest.blobId]]);
  });
});
