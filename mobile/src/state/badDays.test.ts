import type { Conditions } from "../store/bodies";
import { ActingPhone, keyOf, START, turn } from "../test/actingPhone";
import { ActingServer } from "../test/actingServer";
import { DiskSealed } from "../test/sealed";
import { wishesFor, type Verb } from "@muu/core/mail/wishes";

import type { CopyTrouble, KeptMailsOptions } from "./keptMail";
import type { MailSource, Outcome } from "./source";
import { INBOX } from "./view";

/** docs/specs/L2-mobile-store.md §10: a full disk, a damaged database and a phone that asks for memory. */

const ANA = keyOf("ana");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const [FULL, DAMAGED] = [13, 11];

const phones: ActingPhone[] = [];
afterEach(async () => {
  for (const phone of phones.splice(0)) await phone.close();
});

class Desk {
  source!: MailSource;
  readonly phone = new ActingPhone(["ana"]);
  readonly server = new ActingServer();
  readonly told: (CopyTrouble | undefined)[] = [];
  room: Conditions = { free: 10_000_000_000, saving: true };

  static open(count = 3, extra: Partial<KeptMailsOptions> = {}): Desk {
    const desk = new Desk();
    const { phone, server } = desk;
    phones.push(phone);
    server.now = () => phone.now;
    const inbox = server.folder("Inbox", "inbox");
    server.folder("Archive", "archive");
    for (let n = 0; n < count; n += 1) server.add(inbox, START / 1000 - n);
    phone.stores.onEraseCopy = () => {
      for (const { mail } of [...phone.stores.held.values()].flatMap(({ accounts }) => accounts)) phone.databases.forgetMail(mail);
    };
    const files = new DiskSealed();
    files.conditions = () => Promise.resolve(desk.room);
    let names = 0;
    phone.extra = {
      sealed: { files, random: () => `f${(names += 1)}` },
      onTrouble: () => desk.told.push(phone.mails.trouble(ANA)),
      ...extra,
    };
    return desk;
  }

  async begin(): Promise<this> {
    await this.phone.start();
    this.source = await this.phone.keep("ana", this.server);
    await this.phone.equal("ana");
    return this;
  }

  async list(): Promise<readonly (string | undefined)[]> {
    return (await this.source.page(INBOX, undefined, 99)).rows.map(({ latest }) => this.server.data.messages.get(latest.id)?.blob);
  }

  async act(verb: Verb): Promise<Outcome> {
    const [row] = (await this.source.page(INBOX, undefined, 99)).rows;
    const mailboxes = this.server.mailboxes();
    return this.source.act(wishesFor(verb, row!, { mailboxes, shown: mailboxes[0]?.id }), row!.messages).settled;
  }

  arrives(): string {
    let blob = "";
    this.server.change(() => {
      ({ blob } = this.server.add(this.server.data.folders[0]!.id, Math.floor(this.phone.now / 1000)));
    });
    return blob;
  }

  offline(): void {
    this.server.fault = () => "before";
  }

  /** Until the keeper has nothing to do. */
  async calm(): Promise<void> {
    for (let n = 0; n < 3; n += 1) {
      await this.phone.keeper.asides().catch(() => undefined);
      await turn();
    }
  }
}
const DONE: Outcome = { refused: [], missed: [], folderGone: false, lost: false };

describe("a full disk", () => {
  it("stores what somebody does thanks to the reserve, and once", async () => {
    const desk = await Desk.open().begin();
    desk.offline();
    const { stores, databases } = desk.phone;
    // Something was written before, so there is a file, and its reserve next to it.
    await desk.act({ kind: "star" });
    await desk.calm();
    expect(stores.reserves.size).toBe(1);
    databases.fails = (_file, sql) => (/^(INSERT|DELETE)/.test(sql) && stores.reserves.size > 0 ? FULL : undefined);
    expect(await desk.act({ kind: "archive" })).toEqual(DONE);
    expect(desk.phone.actions("ana").map(({ kind }) => kind)).toEqual(["keywords", "move"]);
    expect(stores.reserves.size).toBe(0);
    expect(desk.server.did).toEqual([]);
  });

  it("does not touch the reserve for the copy", async () => {
    const desk = await Desk.open().begin();
    await desk.act({ kind: "star" });
    await desk.phone.equal("ana");
    let asked = 0;
    desk.phone.stores.onMakeRoom = () => { asked += 1; };
    desk.phone.databases.fails = (file, sql) => (file === "mail.db" && sql.startsWith("INSERT") ? FULL : undefined);
    desk.arrives();
    await desk.source.heed?.();
    expect(asked).toBeGreaterThan(0);
    expect(desk.phone.stores.reserves.size).toBe(1);
  });

  it("goes on with the server when there is no room for the copy, says so, and goes back to it by itself", async () => {
    const desk = await Desk.open().begin();
    const { databases } = desk.phone;
    databases.fails = (file, sql) => (file === "mail.db" && sql.startsWith("INSERT") ? FULL : undefined);
    const blob = desk.arrives();
    expect(await desk.source.heed?.()).toBe(false);
    expect([desk.source.isStuck, desk.phone.mails.trouble(ANA)]).toEqual([true, "full"]);
    expect((await desk.list())[0]).toBe(blob);
    // What there was is not lost: without a server it is there.
    desk.offline();
    expect(await desk.list()).toHaveLength(3);
    desk.server.fault = () => undefined;
    databases.fails = () => undefined;
    await desk.phone.pass(2 * HOUR);
    expect(await desk.source.heed?.()).toBe(true);
    expect(desk.told).toEqual(["full", undefined]);
    desk.offline();
    expect((await desk.list())[0]).toBe(blob);
  });

  it("lets go of the text that nobody opened, and keeps the one that somebody did", async () => {
    const desk = Desk.open();
    desk.room = { free: 10_000_000_000, saving: false };
    await desk.begin();
    const { mails, databases } = desk.phone;
    const messages = (await desk.source.page(INBOX, undefined, 99)).rows.map(({ latest }) => latest);
    await turn(() => desk.server.reads > 0);
    await desk.phone.pass(1000);
    await mails.reading(ANA)!.read(messages.slice(0, 1));
    await desk.calm();
    let isFull = true;
    databases.fails = (file, sql) => {
      if (file !== "mail.db") return undefined;
      if (sql.startsWith("DELETE FROM body")) isFull = false;
      return isFull && sql.startsWith("INSERT INTO message") ? FULL : undefined;
    };
    const blob = desk.arrives();
    // Meanwhile the list is of the server.
    expect(await desk.source.heed?.()).toBe(false);
    expect((await desk.list())[0]).toBe(blob);
    expect(isFull).toBe(false);
    await desk.phone.pass(5_000);
    expect(await desk.source.heed?.()).toBe(true);
    desk.offline();
    const { texts } = await mails.reading(ANA)!.read(messages);
    expect([...texts.keys()]).toEqual([messages[0]!.id]);
  });

  it("with little room left, keeps up with what changes and brings nothing else", async () => {
    const desk = Desk.open(400);
    desk.room = { free: 150_000_000, saving: false };
    await desk.phone.start();
    desk.source = await desk.phone.keep("ana", desk.server);
    await turn(() => desk.phone.mails.status(ANA)?.lastSync !== undefined);
    await desk.source.heed?.();
    const queries = (): number => desk.server.requests.filter((names) => names.includes("Email/query")).length;
    expect([queries(), desk.server.reads]).toEqual([0, 0]);
    // The list asks its server.
    expect(await desk.list()).toHaveLength(99);
    desk.room = { free: 10_000_000_000, saving: false };
    await desk.phone.equal("ana");
    expect(queries()).toBeGreaterThan(1);
  });
});

describe("a copy that is damaged", () => {
  /** What the library says of the pages of a file, until there is another in its place. */
  const spoil = ({ phone: { databases, stores } }: Desk, isReallySo = true): void => {
    let isGone = false;
    const before = stores.onEraseCopy;
    stores.onEraseCopy = (folder) => {
      isGone = true;
      before(folder);
    };
    databases.fails = (file, sql) => {
      if (file !== "mail.db" || isGone) return undefined;
      return /FROM (message|convo)/.test(sql) || (isReallySo && sql.startsWith("PRAGMA quick_check")) ? DAMAGED : undefined;
    };
  };

  it("is found while it is used, looked at once more, and downloaded again", async () => {
    const desk = await Desk.open().begin();
    spoil(desk);
    // Meanwhile there is the server.
    expect(await desk.list()).toHaveLength(3);
    await desk.calm();
    await desk.phone.equal("ana");
    expect(desk.told).toEqual(["refilling", undefined]);
    // Looking at everything again for another reason is not that.
    await desk.phone.pass(HOUR);
    desk.server.refill();
    await desk.source.heed?.();
    await desk.phone.equal("ana");
    expect(desk.told).toHaveLength(2);
    desk.offline();
    expect(await desk.list()).toHaveLength(3);
  });

  it("is not erased when the second look finds nothing wrong", async () => {
    const desk = await Desk.open().begin();
    let erased = 0;
    desk.phone.stores.onEraseCopy = () => { erased += 1; };
    spoil(desk, false);
    erased = 0;
    desk.phone.stores.onEraseCopy = () => { erased += 1; };
    await desk.list();
    await desk.calm();
    desk.phone.databases.fails = () => undefined;
    await desk.phone.equal("ana");
    expect([erased, desk.told]).toEqual([0, []]);
    desk.offline();
    expect(await desk.list()).toHaveLength(3);
  });

  it.each([7, 8, 10, 14, 15, undefined])("is not one that fails with %s: nothing is erased", async (code) => {
    const desk = await Desk.open().begin();
    let erased = 0;
    desk.phone.stores.onEraseCopy = () => { erased += 1; };
    desk.phone.databases.fails = (file, sql) => (file === "mail.db" && !sql.startsWith("PRAGMA") ? (code ?? -1) : undefined);
    expect(await desk.list()).toHaveLength(3);
    await desk.source.heed?.();
    await desk.calm();
    expect(erased).toBe(0);
  });

  it("the third time in a week is not filled again until the person asks, or the week is over", async () => {
    const desk = await Desk.open().begin();
    for (let n = 0; n < 3; n += 1) {
      spoil(desk);
      await desk.list();
      await desk.calm();
      if (n < 2) await desk.phone.equal("ana");
      await desk.phone.pass(DAY);
      await desk.source.heed?.();
    }
    const { mails } = desk.phone;
    expect(mails.trouble(ANA)).toBe("failing");
    const queries = (): number => desk.server.requests.filter((names) => names.includes("Email/changes")).length;
    const before = queries();
    expect(await desk.list()).toHaveLength(3);
    await desk.phone.pass(DAY);
    await desk.source.heed?.();
    expect([queries(), mails.trouble(ANA)]).toEqual([before, "failing"]);
    await mails.keepAgain(ANA);
    await turn(() => mails.trouble(ANA) === undefined);
    await desk.phone.equal("ana");
    desk.offline();
    expect(await desk.list()).toHaveLength(3);
  });

  it("starts again by itself when the week is over", async () => {
    const desk = await Desk.open().begin();
    desk.phone.owners = desk.phone.owners.map((owner) => ({ ...owner, damaged: { a1: [1, 2, 3].map((n) => desk.phone.now - n) } }));
    await desk.phone.restart();
    desk.source = await desk.phone.keep("ana", desk.server);
    await desk.source.heed?.();
    expect(desk.phone.mails.trouble(ANA)).toBe("failing");
    await desk.phone.pass(7 * DAY);
    await desk.source.heed?.();
    await desk.phone.equal("ana");
    expect(desk.phone.mails.trouble(ANA)).toBeUndefined();
  });
});

it("what waits outlives the damage of its database, and is sent once", async () => {
  const desk = await Desk.open().begin();
  desk.offline();
  const [first] = await desk.list();
  await desk.act({ kind: "archive" });
  const { databases, stores } = desk.phone;
  const own = [...stores.held.values()][0]!.accounts[0]!.own;
  databases.fails = (_file, sql, _params, key) => (key === own && !/^PRAGMA (?!quick_check)|sqlite_schema|load_extension/.test(sql) ? DAMAGED : undefined);
  await desk.act({ kind: "star" });
  await desk.calm();
  await turn(() => desk.phone.actions("ana").length > 0);
  expect([...stores.aside.values()].map(({ about }) => about.reason)).toEqual(["damaged"]);
  desk.server.fault = () => undefined;
  desk.phone.mails.networkChanged();
  await desk.phone.equal("ana");
  expect(desk.server.did.filter(({ blob }) => blob === first)).toEqual([{ blob: first, what: "Inbox to Archive" }]);
});

describe("a phone that asks for memory", () => {
  it("closes what nobody looks at, and opens it with its news or with who looks", async () => {
    const desk = await Desk.open().begin();
    const { mails, databases } = desk.phone;
    const open = databases.open;
    mails.letGo(new Set([ANA]));
    await desk.calm();
    expect(databases.open).toBe(open);
    mails.letGo(new Set());
    await desk.calm();
    expect(databases.open).toBe(open - 2);
    const asked = desk.server.requests.length;
    mails.networkChanged();
    await desk.calm();
    expect([databases.open, desk.server.requests.length]).toEqual([open - 2, asked]);
    const blob = desk.arrives();
    await desk.source.heed?.();
    await desk.phone.equal("ana");
    expect(databases.open).toBe(open);
    mails.letGo(new Set());
    await desk.calm();
    desk.offline();
    expect((await desk.list())[0]).toBe(blob);
  });
});

it("a second look that finds nothing wrong brings nothing back that was done already", async () => {
  const desk = await Desk.open().begin();
  desk.offline();
  const [first] = await desk.list();
  await desk.act({ kind: "archive" });
  const { databases, keeper } = desk.phone;
  let isOnce = true;
  databases.fails = (file, sql) => {
    if (file !== "own.db" || !sql.startsWith("INSERT") || !isOnce) return undefined;
    isOnce = false;
    return DAMAGED;
  };
  desk.server.fault = () => undefined;
  desk.phone.mails.networkChanged();
  await desk.phone.equal("ana");
  await keeper.asides();
  await desk.phone.restart();
  desk.source = await desk.phone.keep("ana", desk.server);
  await desk.phone.equal("ana");
  expect(desk.server.did).toEqual([{ blob: first, what: "Inbox to Archive" }]);
  expect(desk.phone.stores.aside.size).toBe(0);
});

it("taking back something from before its database was damaged takes nothing else with it", async () => {
  const desk = await Desk.open().begin();
  const [row, other] = (await desk.source.page(INBOX, undefined, 99)).rows;
  const mailboxes = desk.server.mailboxes();
  const shown = mailboxes[0]?.id;
  const star = desk.source.act(wishesFor({ kind: "star" }, row!, { mailboxes, shown }), row!.messages);
  await star.settled;
  await desk.phone.equal("ana");
  const { databases, stores } = desk.phone;
  const own = [...stores.held.values()][0]!.accounts[0]!.own;
  databases.fails = (_file, sql, _params, key) => (key === own && !/^PRAGMA (?!quick_check)|sqlite_schema|load_extension/.test(sql) ? DAMAGED : undefined);
  desk.offline();
  await desk.act({ kind: "star" });
  await desk.calm();
  expect(stores.aside.size).toBe(1);
  await desk.source.act(wishesFor({ kind: "archive" }, other!, { mailboxes, shown }), other!.messages).settled;
  await desk.source.undo(star.id);
  expect(desk.phone.actions("ana").map(({ kind }) => kind)).toContain("move");
});

describe("a database that takes long to close", () => {
  const ends: (() => void)[] = [];
  // Before the phone is closed, that waits for them.
  afterEach(() => {
    for (const end of ends.splice(0)) end();
  });
  /** Closes of that file end when it is said. The keeper waits two seconds, and here it is said when they are over. */
  const slow = ({ phone: { databases } }: Desk, wanted: string): (() => void) => {
    let end: () => void = () => undefined;
    const over = new Promise<void>((resolve) => {
      end = resolve;
    });
    ends.push(end);
    databases.beforeClose = (file) => (file === wanted ? over : Promise.resolve());
    return end;
  };

  it("is waited for, and never given to anybody closed", async () => {
    const desk = await Desk.open().begin();
    const end = slow(desk, "mail.db");
    desk.phone.mails.letGo(new Set());
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    desk.phone.databases.beforeClose = () => Promise.resolve();
    desk.offline();
    const asked = desk.list();
    // It is still closing when its turn comes.
    await new Promise((resolve) => setTimeout(resolve, 300));
    end();
    expect(await asked).toHaveLength(3);
    desk.server.fault = () => undefined;
    const blob = desk.arrives();
    await desk.source.heed?.();
    await desk.phone.equal("ana");
    expect((await desk.list())[0]).toBe(blob);
  }, 20_000);

  it("that never closes holds up nobody: with a connection it is the app of before", async () => {
    const desk = await Desk.open().begin();
    slow(desk, "mail.db");
    desk.phone.mails.letGo(new Set());
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    const blob = desk.arrives();
    expect((await desk.list())[0]).toBe(blob);
    const begun = Date.now();
    for (let n = 0; n < 5; n += 1) expect(await desk.list()).toHaveLength(4);
    expect(Date.now() - begun).toBeLessThan(1_000);
    // Nor is another one made over the same files.
    expect(desk.phone.databases.open).toBe(2);
    // What is not of that file goes on.
    expect(await desk.act({ kind: "star" })).toEqual(DONE);
    // Nor deleted under it: whatever it writes when it ends would be over the next one.
    await expect(desk.phone.keeper.eraseMail("ana", "a1")).rejects.toMatchObject({ trouble: "closed" });
  }, 20_000);

  it("is looked at when it closes: what waits is not lost, nor what comes after it", async () => {
    const desk = await Desk.open().begin();
    desk.offline();
    await desk.act({ kind: "star" });
    const end = slow(desk, "own.db");
    let isOnce = true;
    desk.phone.databases.fails = (file, sql) => {
      if (file !== "own.db" || !sql.startsWith("INSERT") || !isOnce) return undefined;
      isOnce = false;
      return DAMAGED;
    };
    await desk.act({ kind: "archive" });
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    desk.phone.databases.beforeClose = () => Promise.resolve();
    end();
    await desk.calm();
    expect(await desk.act({ kind: "archive" })).toEqual(DONE);
    desk.server.fault = () => undefined;
    desk.phone.mails.networkChanged();
    await desk.phone.equal("ana");
    expect(desk.server.did.map(({ what }) => what)).toEqual(["+$flagged", "Inbox to Archive"]);
  }, 20_000);
});

it("a second look that nobody can answer closes nothing for good", async () => {
  const desk = await Desk.open().begin();
  desk.offline();
  await desk.act({ kind: "star" });
  const { databases } = desk.phone;
  let isOnce = true;
  databases.fails = (file, sql) => {
    if (file !== "own.db") return undefined;
    if (sql.startsWith("PRAGMA quick_check")) return 10;
    if (!sql.startsWith("INSERT") || !isOnce) return undefined;
    isOnce = false;
    return DAMAGED;
  };
  expect((await desk.act({ kind: "archive" })).refused).toHaveLength(1);
  await desk.calm();
  databases.fails = () => undefined;
  expect(await desk.act({ kind: "archive" })).toEqual(DONE);
  desk.server.fault = () => undefined;
  desk.phone.mails.networkChanged();
  await desk.phone.equal("ana");
  expect(desk.server.did.map(({ what }) => what)).toEqual(["+$flagged", "Inbox to Archive"]);
});

it("a look that nobody can answer, asked for by somebody else, costs whoever acts nothing", async () => {
  const desk = await Desk.open().begin();
  desk.offline();
  await desk.act({ kind: "star" });
  const { databases, keeper } = desk.phone;
  databases.fails = (file, sql) => (file !== "own.db" ? undefined : sql.startsWith("PRAGMA quick_check") ? 10 : sql.includes("FROM draft") ? DAMAGED : undefined);
  await (await keeper.open("ana", "a1")).own.all("SELECT id FROM draft").catch(() => undefined);
  await desk.calm();
  expect(await desk.act({ kind: "archive" })).toEqual(DONE);
});

it("nobody else waits for a Keystore that hangs", async () => {
  const desk = await Desk.open().begin();
  await desk.phone.restart();
  desk.phone.stores.open = () => new Promise(() => undefined);
  desk.source = await desk.phone.keep("ana", desk.server);
  const first = desk.source.page(INBOX, undefined, 99);
  await desk.phone.pass(5_000);
  expect((await first).rows).toHaveLength(3);
  // No more time goes by: whoever waited for it would wait for ever.
  const others = Promise.all([desk.list(), desk.list(), desk.act({ kind: "archive" })]);
  expect(await Promise.race([others, new Promise((resolve) => setTimeout(resolve, 1_000, "waits"))])).toEqual([expect.any(Array), expect.any(Array), DONE]);
}, 20_000);

it("what cannot even be read holds up nothing that is asked for at once", async () => {
  const desk = await Desk.open().begin();
  desk.offline();
  await desk.act({ kind: "star" });
  await desk.phone.restart();
  desk.phone.databases.fails = (file, sql) => (file === "own.db" && !sql.startsWith("PRAGMA") ? 10 : undefined);
  desk.server.fault = () => undefined;
  desk.source = await desk.phone.keep("ana", desk.server);
  expect(await desk.act({ kind: "archive" })).toEqual(DONE);
  expect(desk.server.did.map(({ what }) => what)).toEqual(["Inbox to Archive"]);
  // What only the server can undo waits for what was done before, and nobody knows what that is.
  const [row] = (await desk.source.page(INBOX, undefined, 99)).rows;
  expect((await desk.source.act([{ kind: "erase", ids: [row!.latest.id] }], row!.messages).settled).refused).toHaveLength(1);
});

it("what is let go of on a full disk stays in the file, and the rounds rest in between", async () => {
  const desk = Desk.open(300);
  desk.room = { free: 10_000_000_000, saving: false };
  await desk.begin();
  await turn(() => desk.server.reads >= 30);
  await desk.phone.pass(1_000);
  const { databases, mails } = desk.phone;
  const said: string[] = [];
  desk.room = { free: 0, saving: false };
  databases.fails = (file, sql) => {
    if (file === "mail.db") said.push(sql.split(" ").slice(0, 3).join(" "));
    return file === "mail.db" && sql.startsWith("INSERT INTO message") ? FULL : undefined;
  };
  desk.arrives();
  const asked = desk.server.requests.length;
  await desk.source.heed?.();
  await desk.calm();
  expect(said.filter((sql) => sql.startsWith("DELETE FROM body"))).toHaveLength(1);
  expect(said.filter((sql) => sql.includes("incremental_vacuum"))).toEqual([]);
  expect(desk.server.requests.length - asked).toBeLessThan(4);
  await desk.phone.pass(5_000);
  await desk.source.heed?.();
  await desk.calm();
  expect(said.filter((sql) => sql.startsWith("DELETE FROM body")).length).toBeGreaterThan(1);
  expect(said.filter((sql) => sql.includes("incremental_vacuum"))).toEqual([]);
  // With room again it goes on, and gives back what it does not use.
  desk.room = { free: 10_000_000_000, saving: false };
  databases.fails = (file, sql) => { if (file === "mail.db") said.push(sql); return undefined; };
  await desk.phone.pass(2 * DAY);
  await desk.source.heed?.();
  await desk.phone.equal("ana");
  expect(mails.trouble(ANA)).toBeUndefined();
  await turn(() => said.some((sql) => sql.includes("incremental_vacuum")));
}, 30_000);

describe("what waits in a database that is damaged before anybody read it", () => {
  const isOpening = (sql: string): boolean => /^PRAGMA (?!quick_check)|sqlite_schema|load_extension/.test(sql);
  /** Archived, starred and archived without a connection, and the app closed. */
  const waiting = async (): Promise<{ readonly desk: Desk; readonly own: string; readonly blobs: readonly (string | undefined)[] }> => {
    const desk = await Desk.open(5).begin();
    desk.offline();
    const blobs = await desk.list();
    await desk.act({ kind: "archive" });
    await desk.act({ kind: "star" });
    await desk.act({ kind: "archive" });
    return { desk, own: [...desk.phone.stores.held.values()][0]!.accounts[0]!.own, blobs };
  };
  const again = async (desk: Desk): Promise<void> => {
    await desk.phone.restart();
    desk.source = await desk.phone.keep("ana", desk.server, false);
    await desk.calm();
    // The copy of the mail went with it, and comes back with a connection.
    await desk.list().catch(() => undefined);
    await desk.calm();
  };
  const online = async (desk: Desk): Promise<void> => {
    desk.server.fault = () => undefined;
    desk.phone.mails.networkChanged();
    await desk.phone.equal("ana");
  };
  const wrong = (desk: Desk): readonly string[] => desk.phone.mails.waiting(ANA)?.wrong.map(({ kind }) => kind) ?? [];
  const all = (blobs: readonly (string | undefined)[]) => [
    { blob: blobs[0], what: "Inbox to Archive" },
    { blob: blobs[1], what: "+$flagged" },
    { blob: blobs[1], what: "Inbox to Archive" },
  ];

  it("goes on in the next one, whole and once, also without a connection and when the app is closed again", async () => {
    const { desk, own, blobs } = await waiting();
    // Only the pages of what was being written: somebody else finds it.
    desk.phone.databases.fails = (_file, sql, _params, key) => (key === own && (sql.startsWith("PRAGMA quick_check") || sql.includes("draft")) ? DAMAGED : undefined);
    await desk.phone.restart();
    const { own: connection } = await desk.phone.keeper.open("ana", "a1");
    await connection.all("SELECT id FROM draft").catch(() => undefined);
    await desk.calm();
    expect(desk.phone.stores.aside.size).toBe(1);
    desk.source = await desk.phone.keep("ana", desk.server, false);
    await desk.calm();
    expect(desk.phone.mails.waiting(ANA)).toMatchObject({ unsent: 2, wrong: [] });
    await again(desk);
    expect(desk.phone.mails.waiting(ANA)).toMatchObject({ unsent: 2, wrong: [] });
    await online(desk);
    expect(desk.server.did).toEqual(all(blobs));
    expect(wrong(desk)).toEqual([]);
    await again(desk);
    await online(desk);
    expect(desk.server.did).toHaveLength(3);
  });

  it("is told when some of it cannot be read, and the rest goes on", async () => {
    const { desk, own, blobs } = await waiting();
    // The page of the second one: neither it nor the way past it.
    desk.phone.databases.fails = (_file, sql, params, key) => {
      if (key !== own || isOpening(sql)) return undefined;
      return sql.startsWith("PRAGMA quick_check") || sql.startsWith("SELECT * FROM action ORDER") || (sql.includes("seq > ?") && params[0] === 1) || (sql.includes("seq = ?") && params[0] === 2) ? DAMAGED : undefined;
    };
    await again(desk);
    await online(desk);
    expect(desk.server.did).toEqual(all(blobs).filter((_one, n) => n !== 1));
    expect(wrong(desk)).toEqual(["unread"]);
    // Until the person says that they saw it.
    await again(desk);
    expect(wrong(desk)).toEqual(["unread"]);
    await desk.phone.mails.saw(ANA, desk.phone.mails.waiting(ANA)!.wrong[0]!);
    await again(desk);
    expect(wrong(desk)).toEqual([]);
  });

  it("that does not open at all is told, and nothing of it is made up", async () => {
    const { desk, own } = await waiting();
    desk.phone.databases.fails = (_file, sql, _params, key) => (key === own && !/^PRAGMA (cipher_version|compile_options)/.test(sql) ? DAMAGED : undefined);
    await again(desk);
    expect(wrong(desk)).toEqual(["unread"]);
    await online(desk);
    expect(desk.server.did).toEqual([]);
    expect(await desk.act({ kind: "star" })).toEqual(DONE);
  });

  it("is not lost when the app is closed between putting it aside and beginning the next one", async () => {
    const { desk, own, blobs } = await waiting();
    desk.phone.databases.fails = (_file, sql, _params, key) => (key === own && !isOpening(sql) && !/action|sqlite_sequence|meta/.test(sql) ? DAMAGED : undefined);
    const { store } = desk.phone.owners[0]!;
    await desk.phone.close();
    await desk.phone.stores.setAside(store!, "a1", "damaged");
    await again(desk);
    await online(desk);
    expect(desk.server.did).toEqual(all(blobs));
  });

  it("was asked for already, and is not done again when somebody put the message back", async () => {
    const desk = await Desk.open(3).begin();
    const [first] = await desk.list();
    // The answer is lost.
    desk.server.fault = () => (desk.server.requests.at(-1)?.includes("Email/set") === true ? "after" : undefined);
    await desk.act({ kind: "star" });
    await turn(() => desk.server.did.length === 1);
    await turn(() => desk.phone.actions("ana")[0]?.asked !== null);
    const [{ asked } = {}] = desk.phone.actions("ana");
    desk.offline();
    const own = [...desk.phone.stores.held.values()][0]!.accounts[0]!.own;
    desk.phone.databases.fails = (_file, sql, _params, key) => (key === own && (sql.startsWith("PRAGMA quick_check") || sql.startsWith("SELECT * FROM action ORDER")) ? DAMAGED : undefined);
    await again(desk);
    expect(desk.phone.actions("ana")).toMatchObject([{ asked, seq: 1 }]);
    await online(desk);
    expect(desk.server.did).toEqual([{ blob: first, what: "+$flagged" }]);
  });

  it("does not come back from an older one when the next is damaged too", async () => {
    const { desk, own, blobs } = await waiting();
    const spoiled = new Set([own]);
    desk.phone.databases.fails = (_file, sql, _params, key) => (spoiled.has(key) && (sql.startsWith("PRAGMA quick_check") || sql.startsWith("SELECT * FROM action ORDER")) ? DAMAGED : undefined);
    await again(desk);
    await online(desk);
    expect(desk.server.did).toEqual(all(blobs));
    await desk.phone.pass(1_000);
    spoiled.add([...desk.phone.stores.held.values()][0]!.accounts[0]!.own);
    desk.offline();
    await again(desk);
    expect(desk.phone.actions("ana")).toEqual([]);
    await online(desk);
    expect(desk.phone.stores.aside.size).toBe(2);
    expect(desk.server.did).toHaveLength(3);
  });
});

describe("what waited in databases that were damaged one after another", () => {
  const ownOf = (desk: Desk): string => [...desk.phone.stores.held.values()][0]!.accounts[0]!.own;
  const spoiled = new Set<string>();
  beforeEach(() => {
    spoiled.clear();
  });
  /** Damaged, and every row can be read by itself. */
  const spoil = (desk: Desk): void => {
    spoiled.add(ownOf(desk));
    desk.phone.databases.fails = (_file, sql, _params, key) => (spoiled.has(key) && (sql.startsWith("PRAGMA quick_check") || sql.startsWith("SELECT * FROM action ORDER")) ? DAMAGED : undefined);
  };
  const again = async (desk: Desk, isOpen = false): Promise<void> => {
    await desk.phone.pass(1_000);
    await desk.phone.restart();
    desk.source = await desk.phone.keep("ana", desk.server, isOpen);
    await desk.calm();
  };
  const online = async (desk: Desk): Promise<void> => {
    desk.server.fault = () => undefined;
    desk.phone.mails.networkChanged();
    await desk.phone.equal("ana");
  };
  const kinds = (desk: Desk): readonly unknown[] => desk.phone.actions("ana").map(({ kind }) => kind);

  it("is not done again when the last of them goes, although another device changed it since", async () => {
    const desk = await Desk.open().begin();
    desk.offline();
    const [first] = await desk.list();
    await desk.act({ kind: "star" });
    spoil(desk);
    await again(desk);
    await online(desk);
    desk.server.change((touch) => {
      const message = desk.server.live().find(({ blob }) => blob === first)!;
      message.keywords = {};
      touch(message);
    });
    await desk.source.heed?.();
    desk.offline();
    spoil(desk);
    await again(desk);
    // Everything of the last one could be read, and it goes (ownDrafts.ts).
    const [, last] = [...desk.phone.stores.aside.keys()];
    await desk.phone.keeper.emptied(last!);
    await again(desk);
    await online(desk);
    expect(desk.server.did).toEqual([{ blob: first, what: "+$flagged" }]);
    expect(desk.server.live().find(({ blob }) => blob === first)?.keywords).toEqual({});
  });

  it.each(["asides", "openAside", "its key"] as const)("waits for %s to answer, and nothing new takes its place", async (call) => {
    const desk = await Desk.open().begin();
    desk.offline();
    const [first] = await desk.list();
    await desk.act({ kind: "star" });
    spoil(desk);
    // Put aside, and the app closed.
    await desk.phone.close();
    await desk.phone.stores.setAside(desk.phone.owners[0]!.store!, "a1", "damaged");
    const { stores } = desk.phone;
    const { failing, openAside } = stores;
    if (call === "its key") stores.openAside = () => Promise.resolve({ status: "lost" });
    else failing.add(call);
    desk.server.fault = () => undefined;
    await again(desk, true);
    // With a connection it is the app of before.
    const { did } = desk.server;
    expect(await desk.act({ kind: "archive" })).toEqual(DONE);
    expect(did).toEqual([{ blob: first, what: "Inbox to Archive" }]);
    expect(kinds(desk)).toEqual([]);
    failing.clear();
    stores.openAside = openAside;
    await desk.phone.pass(61_000);
    await desk.phone.equal("ana");
    await turn(() => did.length === 2);
    expect(did.at(-1)).toEqual({ blob: first, what: "+$flagged" });
    expect(desk.phone.mails.waiting(ANA)?.wrong).toEqual([]);
  });

  it("is tried again when it does not open for a moment, and told as lost only after some minutes of it", async () => {
    for (const minutes of [2, 7]) {
      const desk = await Desk.open().begin();
      desk.offline();
      await desk.act({ kind: "star" });
      spoil(desk);
      const own = ownOf(desk);
      const before = desk.phone.databases.fails;
      desk.phone.databases.fails = (file, sql, params, key) => (key === own && desk.phone.stores.aside.size > 0 && !sql.startsWith("PRAGMA c") ? 10 : before(file, sql, params, key));
      await again(desk);
      for (let n = 0; n < minutes; n += 1) {
        // Asked for many times in a minute it is one.
        for (let times = 0; times < 5; times += 1) await desk.phone.keeper.open("ana", "a1").catch(() => undefined);
        await desk.phone.pass(61_000);
        await desk.calm();
      }
      desk.phone.databases.fails = before;
      await desk.phone.pass(61_000);
      await desk.calm();
      const isLost = minutes > 5;
      expect(kinds(desk)).toEqual(isLost ? [] : ["keywords"]);
      expect(desk.phone.mails.waiting(ANA)?.wrong.map(({ kind }) => kind)).toEqual(isLost ? ["unread"] : []);
    }
  });

  it("is taken from the last one, whatever the clock said, and although an older one does not open", async () => {
    const desk = await Desk.open().begin();
    desk.offline();
    const [first] = await desk.list();
    await desk.act({ kind: "star" });
    // The first one opens no more. The app was open, and nothing of it was lost.
    const own = ownOf(desk);
    desk.phone.databases.fails = (_file, sql, _params, key) => (key === own && !/^PRAGMA (cipher_version|compile_options)/.test(sql) ? DAMAGED : undefined);
    await desk.act({ kind: "star" });
    await desk.calm();
    await turn(() => ownOf(desk) !== own);
    desk.server.fault = () => undefined;
    await desk.source.heed?.();
    await desk.phone.equal("ana");
    desk.offline();
    await desk.act({ kind: "archive" });
    const [next, before] = [ownOf(desk), desk.phone.databases.fails];
    desk.phone.databases.fails = (file, sql, params, key) => (key === next && (sql.startsWith("PRAGMA quick_check") || sql.startsWith("SELECT * FROM action ORDER")) ? DAMAGED : before(file, sql, params, key));
    // The clock of the phone was put back.
    await desk.phone.close();
    desk.phone.now -= HOUR;
    await again(desk);
    expect(kinds(desk)).toEqual(["move"]);
    expect(desk.phone.mails.waiting(ANA)?.wrong).toEqual([]);
    await online(desk);
    expect(desk.server.did.at(-1)).toEqual({ blob: first, what: "Inbox to Archive" });
  });

  it("goes before what was done after it, and takes the place of nothing", async () => {
    const desk = await Desk.open(4).begin();
    desk.offline();
    const blobs = await desk.list();
    await desk.act({ kind: "archive" });
    await desk.act({ kind: "archive" });
    spoil(desk);
    await desk.phone.close();
    await desk.phone.stores.setAside(desk.phone.owners[0]!.store!, "a1", "damaged");
    // One in its place with a row of its own, as an earlier version of the app left.
    const kept = desk.phone.stores.aside;
    const [[name, aside] = []] = [...kept];
    kept.clear();
    await desk.phone.start();
    desk.server.fault = () => undefined;
    desk.source = await desk.phone.keep("ana", desk.server);
    await desk.phone.equal("ana");
    desk.offline();
    const { rows } = await desk.source.page(INBOX, undefined, 99);
    const mailboxes = desk.server.mailboxes();
    await desk.source.act(wishesFor({ kind: "star" }, rows[2]!, { mailboxes, shown: mailboxes[0]?.id }), rows[2]!.messages).settled;
    kept.set(name!, aside!);
    await again(desk);
    expect(kinds(desk)).toEqual(["move", "move", "keywords"]);
    await online(desk);
    expect(desk.server.did).toEqual([{ blob: blobs[0], what: "Inbox to Archive" }, { blob: blobs[1], what: "Inbox to Archive" }, { blob: blobs[2], what: "+$flagged" }]);
  });

  it("is of what is known here, when the file says something older", async () => {
    const desk = await Desk.open().begin();
    await desk.act({ kind: "star" });
    await desk.phone.equal("ana");
    desk.offline();
    await desk.act({ kind: "archive" });
    const own = ownOf(desk);
    // What a file has whose last changes were lost: a row that was done and went.
    desk.phone.databases.sql(own, "INSERT INTO action (seq, kind, targets, change, made, signin) SELECT 1, kind, targets, change, made, signin FROM action");
    spoil(desk);
    desk.phone.databases.fails = (_file, sql, _params, key) => (key === own && (sql.startsWith("PRAGMA quick_check") || sql.includes("FROM draft")) ? DAMAGED : undefined);
    await (await desk.phone.keeper.open("ana", "a1")).own.all("SELECT id FROM draft").catch(() => undefined);
    await desk.calm();
    expect(ownOf(desk)).not.toBe(own);
    expect(desk.phone.actions("ana").map(({ seq }) => seq)).toEqual([2]);
  });
});

it("what waits goes out by itself when a Keystore that hung answers", async () => {
  const desk = await Desk.open().begin();
  desk.offline();
  const [first] = await desk.list();
  await desk.act({ kind: "archive" });
  await desk.phone.restart();
  const { stores } = desk.phone;
  const open = stores.open;
  let answer: () => void = () => undefined;
  const hangs = new Promise<void>((resolve) => {
    answer = resolve;
  });
  stores.open = async (...asked) => {
    await hangs;
    return open(...asked);
  };
  desk.server.fault = () => undefined;
  desk.source = await desk.phone.keep("ana", desk.server);
  await desk.phone.pass(5_000);
  expect(desk.server.did).toEqual([]);
  answer();
  // No news, no clock and nobody who asks.
  await turn(() => desk.server.did.length > 0);
  expect(desk.server.did).toEqual([{ blob: first, what: "Inbox to Archive" }]);
});
