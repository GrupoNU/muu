import type { Email, Mailbox } from "@muu/core/mail/types";
import { inverseOf, wishesFor, type Verb, type Wish } from "@muu/core/mail/wishes";

import { ActingServer, SNOOZED } from "../test/actingServer";
import { keyOf, ActingPhone, START, turn } from "../test/actingPhone";
import { randomOf, type Message } from "../test/mailServer";
import { folderKey, type MailSync } from "../store/sync";
import type { Row } from "./rows";
import type { MailSource } from "./source";

/** How many random stories. A long run asks for more. */
const SEEDS = Number(process.env.MUU_SEEDS ?? 30);
const FIRST_SEED = Number(process.env.MUU_SEED ?? 0);
const STEPS = 28;

interface State {
  readonly folder: string;
  readonly keywords: readonly string[];
}
const textOf = ({ folder, keywords }: State): string => [folder, ...[...keywords].sort()].join(" ");
const stateOf = (server: ActingServer, { folder, keywords }: Message): State => ({ folder: server.nameOf(folder), keywords: Object.keys(keywords) });

/**
 * A person who acts on the mail of a phone while its connection comes and goes, answers are
 * lost, the app is closed at any transaction, other devices change the same mail, and the
 * server is restored or filled again. And the memory of the phone damages the database where
 * that waits, again and again, or does not answer for a moment.
 *
 * What should be is kept apart from everything under test: `model` has, for each message that
 * nobody else touches (known by its bytes, that no epoch changes), what the person did to it,
 * in order. After each step the screen has to say that. At the end the server has it too, and
 * nothing was done to any message that nobody asked for.
 */
class Story {
  readonly server = new ActingServer();
  readonly phone = new ActingPhone(["ana"]);
  private readonly random: (below: number) => number;
  private source!: MailSource;
  private readonly model = new Map<string, State>();
  /** Somebody else decides too what becomes of these. */
  private readonly loose = new Set<string>();
  private readonly allowed = new Set<string>();
  /** What was done to those with something held, after it was: no yes that comes later wins over it. */
  private readonly newer = new Map<string, Map<string, boolean>>();
  /** When each snoozed one comes back. */
  private readonly hours = new Map<string, number>();
  /** Rows that were on the screen before, with the folders as they were called. */
  private readonly read: { readonly row: Row; readonly name: string; readonly folders: readonly Mailbox[]; readonly blobs: ReadonlyMap<string, string> }[] = [];
  private readonly names = new Map<string, string>();
  /** Refused by the server from now on, and how many times in a row it could not do each one. */
  private readonly denied = new Set<string>();
  private readonly busy = new Map<string, number>();
  private isBusy = false;
  private wasRefused = false;
  private months = 0;
  /** Something may have been let go, or refused. If not, nothing has to be said. */
  private mayComplain = false;
  /** The sign-in. Another one takes the store of the one before. */
  private id = "ana";
  private last: { readonly id: number; readonly before: ReadonlyMap<string, State | undefined>; readonly inverse: readonly string[] } | undefined;
  private backup: ReturnType<ActingServer["copy"]> | undefined;
  private mode: "fine" | "offline" | "lossy" = "fine";
  private countdown = Infinity;
  private how: "before" | "after" = "before";
  /** Ids are of something else until the phone looked at everything. */
  private isLost = false;
  /** The databases of the phone that are damaged, and what cannot be read of each: rows by their number, or all of it. */
  private readonly damaged = new Map<string, ReadonlySet<number> | "all">();
  /** The copy of the mail went with the database: until it is here again, the lists have what there is. */
  private isWithoutCopy = false;
  /** The next writing finds the damage. */
  private isFound = false;
  /** Damages that some row did not outlive. */
  damages = 0;
  readonly wrong: string[] = [];
  readonly told: string[] = [];

  constructor(seed: number) {
    const { server } = this;
    this.random = randomOf(seed);
    server.now = () => this.phone.now;
    server.fault = () => {
      if (this.phone.isDead) return this.random(2) === 0 ? "before" : "after";
      if (this.mode === "fine") return undefined;
      return this.mode === "offline" ? "before" : ([undefined, undefined, "before", "after"] as const)[this.random(4)];
    };
    this.phone.kill = () => ((this.countdown -= 1) === 0 ? this.how : undefined);
    this.phone.databases.fails = (file, sql, params, key) => {
      const lost = this.damaged.get(key);
      if (lost === undefined || file !== "own.db") return undefined;
      if (sql.startsWith("PRAGMA quick_check") || sql.startsWith("SELECT * FROM action ORDER") || sql.includes("FROM draft")) return 11;
      if (lost === "all") return /^PRAGMA (cipher_version|compile_options)/.test(sql) ? undefined : 11;
      if (this.isFound && sql.startsWith("INSERT OR REPLACE INTO action")) return 11;
      const [at] = params;
      if (sql.includes("seq = ?") && lost.has(Number(at))) return 11;
      // On its way to the next one, it comes to a page that does not open.
      if (sql.includes("seq > ?")) {
        const next = this.phone.databases.sql(key, "SELECT min(seq) AS n FROM action WHERE seq > ?", String(at))[0]?.n;
        if (next !== null && lost.has(Number(next))) return 11;
      }
      return undefined;
    };
    server.refuses = ({ blob }) => {
      if (this.denied.has(blob)) {
        this.mayComplain = true;
        // If the phone hears it: an answer may be lost, and something else happen before it asks again.
        this.wasRefused ||= this.mode === "fine" && !this.phone.isDead && this.countdown === Infinity;
        this.letGo([blob]);
        return { type: "forbidden" };
      }
      const times = this.busy.get(blob) ?? 0;
      const cannot = this.isBusy && times < 3 && this.random(2) === 0;
      this.busy.set(blob, cannot ? times + 1 : 0);
      return cannot ? { type: "serverFail" } : undefined;
    };
    server.folder("Inbox", "inbox");
    server.folder("Archive", "archive");
    server.folder("Trash", "trash");
    server.folder("Spam", "junk");
    server.folder("Works");
    for (let n = 0; n < 16; n += 1) this.arrive(n % 4 === 0);
    // The same bytes and the same date in two folders: a copy that somebody made.
    const [some] = server.live().filter(({ blob }) => this.loose.has(blob));
    server.add(this.folder("Archive"), some!.second, { blob: some!.blob });
  }

  private get sync(): MailSync {
    return (this.phone.mails as unknown as { readonly all: ReadonlyMap<string, { readonly sync: MailSync }> }).all.get(keyOf(this.id))!.sync;
  }

  /** The folders as the app has them: after a refill, by ids that its server does not know. */
  private get folders(): readonly Mailbox[] {
    return this.sync.folders.length > 0 ? this.sync.folders : this.server.mailboxes();
  }

  private nameOf(id: string): string {
    if (id === " snoozed") return SNOOZED;
    for (const one of [...this.server.data.folders, ...this.folders]) this.names.set(one.id, one.name);
    return this.names.get(id) ?? "?";
  }

  private folder(name: string): string {
    return this.server.data.folders.find((folder) => folder.name === name)?.id ?? "";
  }

  private arrive(isLoose: boolean): void {
    const { server, random } = this;
    const thread = random(3) === 0 ? server.live()[random(server.live().length || 1)]?.thread : undefined;
    const message = server.add(this.folder(["Inbox", "Inbox", "Inbox", "Archive", "Works"][random(5)]!) || this.folder("Inbox"), START / 1000 - random(5_000), thread === undefined ? {} : { thread });
    if (isLoose) this.loose.add(message.blob);
    else this.model.set(message.blob, stateOf(server, message));
  }

  async begin(isOpen = true): Promise<void> {
    // Nothing of the screen outlives the app.
    this.read.length = 0;
    await this.phone.start();
    this.source = await this.phone.keep(this.id, this.server, isOpen).catch(() => this.phone.keep(this.id, this.server, false));
  }

  /** Whatever happened to it, somebody else had a part. */
  private letGo(blobs: Iterable<string>): void {
    for (const blob of blobs) {
      this.loose.add(blob);
      this.newer.delete(blob);
      this.model.delete(blob);
    }
  }

  private blobOf(email: { readonly id: string; readonly blobId?: string | undefined }): string {
    return email.blobId ?? this.server.data.messages.get(email.id)?.blob ?? "?";
  }

  /** Every conversation of a folder, with nothing changing on the phone between two of its pages: when it does, the list is read again. */
  private async list(name: string): Promise<readonly Row[] | undefined> {
    const stamp = (): string => JSON.stringify([this.phone.writes, this.phone.mails.status(keyOf(this.id)), this.sync.rounds]);
    for (let tries = 0; ; tries += 1) {
      const before = stamp();
      const rows = await this.pages(name);
      if (this.phone.isDead || stamp() === before) return rows;
      if (tries > 200) throw new Error("It never rests");
      await turn();
    }
  }

  private async pages(name: string): Promise<readonly Row[] | undefined> {
    const mailboxId = this.folders.find((folder) => folder.name === name)?.id;
    // The phone did not hear of it yet.
    if (mailboxId === undefined) return undefined;
    const view = { kind: "mailbox", mailboxId } as const;
    const rows = new Map<string, Row>();
    const count = 1 + this.random(9);
    let after: Parameters<MailSource["page"]>[1];
    for (let turns = 0; ; turns += 1) {
      if (turns > 60) throw new Error("The list does not end");
      const page = await this.source.page(view, after, count).catch(() => undefined);
      if (page === undefined) return undefined;
      for (const row of page.rows) rows.set(row.key, row);
      if (!page.more) return [...rows.values()];
      after = { row: page.rows.at(-1) ?? after?.row, position: page.position };
    }
  }

  /** What the screen says of each message that is only this person's. */
  async look(when: string): Promise<void> {
    if (this.phone.isDead) return;
    const isEqual = (): boolean => this.phone.mails.status(keyOf(this.id))?.phase === "equal";
    if (isEqual() && this.sync.copyEpoch === this.server.epoch) this.isLost = false;
    if (isEqual()) this.isWithoutCopy = false;
    if (this.isLost) return;
    // What waits has the ids of before, and only the copy says what they are called now (§7.5).
    if (this.isWithoutCopy && this.phone.actions(this.id).some(({ epoch }) => epoch !== this.server.epoch)) return;
    for (const { name } of this.folders) {
      // What it does not say that it has, its server may not give.
      const says = (): boolean => isEqual() && this.sync.covered({ kind: "folder", mailboxId: this.folders.find((folder) => folder.name === name)?.id ?? "" }) !== undefined;
      const wasEqual = says();
      const rows = await this.list(name);
      if (this.phone.isDead || this.isLost) return;
      if (rows === undefined) {
        if (wasEqual && says()) this.wrong.push(`${when}: ${name} cannot be shown, and it is on the phone`);
        continue;
      }
      const seen = new Map(rows.flatMap(({ messages }) => messages.map((email) => [this.blobOf(email), email] as const)));
      for (const [blob, { mailboxIds = {}, keywords = {} }] of seen) {
        const model = this.model.get(blob);
        const now = textOf({ folder: Object.keys(mailboxIds).map((id) => this.nameOf(id)).join("+"), keywords: Object.keys(keywords).filter((keyword) => keywords[keyword] === true) });
        if (model !== undefined && now !== textOf(model)) this.wrong.push(`${when}: ${name} says ${blob} is ${now}, and it is ${textOf(model)}`);
      }
      // Pages of the server and of a phone that is behind it, one after another because an answer
      // was lost: a conversation may be above in one and below in the other. It is read again later.
      const isMixed = this.isWithoutCopy || (!says() && new Set(rows.map(({ latest }) => latest.blobId === undefined)).size > 1);
      for (const [blob, model] of this.model) if (!isMixed && model.folder === name && !seen.has(blob)) this.wrong.push(`${when}: ${name} is without ${blob}`);
    }
  }

  private placeOf({ mailboxIds = {} }: Email): string {
    return Object.keys(mailboxIds).map((id) => this.nameOf(id)).join("+");
  }

  private describe(wish: Wish, blobs: ReadonlyMap<string, string>): readonly string[] {
    if (wish.kind === "mute") return [];
    const what =
      wish.kind === "keywords" ? Object.entries(wish.set).map(([keyword, value]) => `${value ? "+" : "-"}${keyword}`)
      : wish.kind === "move" ? [`${this.nameOf(wish.from)} to ${this.nameOf(wish.to)}`]
      : wish.kind === "snooze" ? [`snooze ${this.nameOf(wish.from)}`]
      : [wish.kind];
    return wish.ids.flatMap((id) => what.map((one) => `${blobs.get(id) ?? "?"} ${one}`));
  }

  private get own(): string | undefined {
    return [...this.phone.stores.held.values()][0]?.accounts[0]?.own;
  }

  private blobsOf(rows: readonly Record<string, unknown>[]): readonly string[] {
    return rows.flatMap((action) => (JSON.parse(String(action.targets)) as { readonly id: string; readonly blob: string }[]).map(({ id, blob }) => blob || (this.server.data.messages.get(id)?.blob ?? "")));
  }

  /** What was known went with the app, and the next start has what can be read. */
  private lose(gone: readonly Record<string, unknown>[], isAll: boolean): void {
    this.letGo(this.blobsOf(gone));
    if (gone.length > 0 || isAll) this.mayComplain = true;
    // What was not seen yet of before is told in the same file, and then it only says that something was lost.
    if (isAll) this.wasRefused = false;
  }

  /** Until what waited in a damaged one is in the one in use, or the app is closed. */
  private async mended(): Promise<void> {
    for (let n = 0; n < 400 && !this.phone.isDead; n += 1) {
      if (n % 100 === 99) await this.phone.pass(61_000);
      const isOpen = await this.phone.keeper.open(this.id, "a1").then(() => true, () => false);
      const own = this.own;
      if (isOpen && own !== undefined && !this.damaged.has(own)) break;
      await turn();
    }
    for (let n = 0; n < 40 && !this.phone.isDead; n += 1) await turn();
  }

  /** A page of `own.db` is not what was written, and somebody finds it: who reads, who writes, or the app when it opens. */
  private async damage(): Promise<string> {
    const { random, phone } = this;
    const { own } = this;
    const rows = phone.actions(this.id);
    if (own === undefined || phone.isDead || this.damaged.has(own) || phone.keeper.openNow(this.id, "a1") === undefined) return "nothing";
    const how = random(4);
    const lost = how === 0 ? "all" : new Set(rows.filter(() => how === 1 && random(3) === 0).map(({ seq }) => Number(seq)));
    this.damaged.set(own, lost);
    const gone = lost === "all" ? rows : rows.filter(({ seq }) => lost.has(Number(seq)));
    this.damages += 1;
    // Nobody had read that there was nothing, and now nobody can.
    if (lost === "all" && rows.length === 0) this.mayComplain = true;
    // Only what nobody else has is lost: the app, that is open, knows what waits.
    const closes = random(2) === 0;
    if (closes) {
      this.lose(gone, lost === "all");
      this.last = undefined;
      await phone.close();
      await this.begin(random(2) === 0);
    } else {
      // What it takes back is known here too, but an answer that was on its way is not on any disk.
      const { own: connection } = await phone.keeper.open(this.id, "a1");
      if (random(2) === 0) this.isFound = true;
      await connection.all("SELECT id FROM draft").catch(() => undefined);
      await phone.keeper.asides().catch(() => undefined);
      this.isFound = false;
    }
    if (random(3) === 0) {
      phone.stores.failing.add(random(2) === 0 ? "asides" : "openAside");
      for (let n = random(40); n > 0; n -= 1) await turn();
      phone.stores.failing.clear();
    }
    this.isWithoutCopy = true;
    await this.mended();
    if (phone.isDead) this.lose(gone, lost === "all");
    return `own.db is damaged: ${lost === "all" ? "all of it" : [...lost].join() || "no row"}${closes ? ", with the app closed" : ""}`;
  }

  /** Everything that could be read of one that was set aside is in the one in use, and it goes (ownDrafts.ts). */
  private async forgetAside(): Promise<string> {
    const { phone } = this;
    const names = [...phone.stores.aside.keys()];
    const name = names[this.random(names.length)];
    if (name === undefined || phone.isDead || phone.keeper.openNow(this.id, "a1") === undefined) return "nothing";
    await phone.keeper.emptied(name).catch(() => false);
    return "a damaged one goes";
  }

  /** What waits is held from now on: the screen has what the server has. */
  private hold(): void {
    const held = this.phone.actions(this.id).filter(({ answered }) => answered === null);
    const blobs = held.flatMap((action) => (JSON.parse(String(action.targets)) as { readonly id: string; readonly blob: string }[]).map(({ id, blob }) => blob || (this.server.data.messages.get(id)?.blob ?? "")));
    const mine = blobs.filter((blob) => this.model.has(blob) || this.newer.has(blob));
    this.letGo(blobs);
    for (const blob of mine) this.newer.set(blob, new Map());
    this.last = undefined;
  }

  /** The hour of what was snoozed came. Its server wakes it, and what did not leave is not asked for. */
  private wake(): void {
    const { server } = this;
    for (const [blob, until] of this.hours) {
      if (until > this.phone.now) continue;
      this.hours.delete(blob);
      this.letGo([blob]);
      const message = server.live().find((one) => one.blob === blob && server.snoozes.has(one.id));
      if (message === undefined) continue;
      server.snoozes.delete(message.id);
      server.change((touch) => {
        message.folder = this.folder("Inbox");
        touch(message);
      });
    }
  }

  private did(wish: Wish, blob: string): void {
    if (wish.kind === "keywords") for (const [keyword, value] of Object.entries(wish.set)) this.newer.get(blob)?.set(keyword, value);
    if (wish.kind === "snooze") this.hours.set(blob, Date.parse(wish.until));
    const model = this.model.get(blob);
    if (model === undefined) return;
    if (wish.kind === "keywords") {
      const keywords = new Set(model.keywords);
      for (const [keyword, value] of Object.entries(wish.set)) if (value) keywords.add(keyword); else keywords.delete(keyword);
      this.model.set(blob, { ...model, keywords: [...keywords] });
    } else if ((wish.kind === "move" || wish.kind === "snooze") && this.nameOf(wish.from) !== model.folder) return;
    else if (wish.kind === "move") this.model.set(blob, { ...model, folder: this.nameOf(wish.to) });
    else if (wish.kind === "snooze") this.model.set(blob, { ...model, folder: SNOOZED });
    else if (wish.kind === "erase") this.model.delete(blob);
  }

  private async act(): Promise<string> {
    const { random, server } = this;
    // Sometimes on something that was read long before, as in a reader that is open.
    const old = random(5) === 0 ? this.read[random(this.read.length)] : undefined;
    const folders = old?.folders ?? this.folders;
    const name = old?.name ?? (random(3) > 0 ? "Inbox" : folders[random(folders.length)]!.name);
    const rows = old === undefined ? await this.list(name) : [old.row];
    const row = rows?.[random(rows.length || 1)];
    if (row === undefined || this.phone.isDead) return "nothing";
    const blobs = old?.blobs ?? new Map(row.messages.map((email) => [email.id, this.blobOf(email)]));
    if (old === undefined) this.read.splice(random(6), 1, { row, name, folders, blobs });
    // While it looks at everything again the screen may show it as it was, and the person saw that.
    if (old === undefined && row.messages.some((email) => (this.model.get(this.blobOf(email))?.folder ?? this.placeOf(email)) !== this.placeOf(email))) return "nothing";
    const verbs: readonly Verb[] = [
      { kind: "archive" }, { kind: "delete" }, { kind: "spam" }, { kind: "notSpam" }, { kind: "markRead" }, { kind: "markUnread" }, { kind: "star" }, { kind: "unstar" }, { kind: "mute" },
      { kind: "move", to: folders[random(folders.length)]!.id }, { kind: "label", set: { $label1: random(2) === 0 } }, { kind: "snooze", until: new Date(this.phone.now + [1, 30, 24 * 400][random(3)]! * 3_600_000).toISOString() },
    ];
    const verb = verbs[random(verbs.length)]!;
    const snoozed = folders.find((folder) => folder.name === SNOOZED)?.id;
    const wishes = wishesFor(verb, row, { mailboxes: folders, shown: folders.find((folder) => folder.name === name)?.id, snoozed });
    if (wishes.length === 0) return "nothing";
    // Of what was only in a page of the server nobody knows the bytes.
    if (old !== undefined) {
      const unproved = row.messages.filter(({ id, blobId }) => blobId === undefined && !server.data.messages.has(id)).map(({ id }) => blobs.get(id) ?? "?");
      if (unproved.length > 0) this.mayComplain = true;
      this.letGo(unproved);
      // Nor is it looked for but where it was, once its id is another one.
      const moved = row.messages.filter((email) => !server.data.messages.has(email.id) && this.model.get(blobs.get(email.id) ?? "?")?.folder !== this.placeOf(email)).map(({ id }) => blobs.get(id) ?? "?");
      if (moved.length > 0) this.mayComplain = true;
      this.letGo(moved);
    }
    const before = new Map([...blobs.values()].map((blob) => [blob, this.model.get(blob)]));
    const mine = wishes.flatMap((wish) => (wish.kind === "mute" ? [] : wish.ids.map((id) => [wish, blobs.get(id) ?? "?"] as const)));
    for (const wish of wishes) for (const one of this.describe(wish, blobs)) this.allowed.add(one);
    const inverse = (inverseOf(wishes, row.messages, snoozed ?? " snoozed", Object.fromEntries(server.snoozes)) ?? []).flatMap((wish) => this.describe(wish, blobs));
    const seq = Math.max(0, ...this.phone.actions(this.id).map((action) => Number(action.seq)));
    const { id, reversible, settled } = this.source.act(wishes, row.messages);
    const outcome = await settled;
    const isErased = wishes.some(({ kind }) => kind === "erase");
    // Nobody was told whether it was stored: what is on the disk says it.
    const isStored = outcome.refused.length === 0 || (this.phone.isDead && this.phone.actions(this.id).some((action) => Number(action.seq) > seq));
    if (isErased && (outcome.lost || this.phone.isDead)) this.letGo(before.keys());
    else if (isStored) for (const [wish, blob] of mine) if (!outcome.missed.includes([...blobs].find(([, one]) => one === blob)?.[0] ?? "")) this.did(wish, blob);
    // To a folder that somebody deleted, and the phone did not hear yet.
    const names = new Set(server.data.folders.map((folder) => folder.name));
    if (mine.some(([wish]) => (wish.kind === "move" && !names.has(this.nameOf(wish.to))) || ((wish.kind === "move" || wish.kind === "snooze") && !names.has(this.nameOf(wish.from))))) {
      this.letGo(before.keys());
      this.mayComplain = true;
    }
    // Undo puts back what the person saw, and that was not how it was.
    this.last = old === undefined && reversible && isStored && !this.phone.isDead ? { id, before, inverse } : undefined;
    return `${verb.kind} ${[...before.keys()].join("+")} in ${name}${old === undefined ? "" : ", read before"}${isStored ? "" : ", not stored"}`;
  }

  private async undo(): Promise<string> {
    const { last } = this;
    this.last = undefined;
    if (last === undefined) return "nothing";
    for (const blob of last.before.keys()) this.newer.delete(blob);
    for (const one of last.inverse) this.allowed.add(one);
    const outcome = await this.source.undo(last.id);
    if (this.phone.isDead) this.letGo(last.before.keys());
    else if (outcome?.refused.length === 0) for (const [blob, state] of last.before) if (state !== undefined && this.model.has(blob)) this.model.set(blob, state);
    return `undo ${[...last.before.keys()].join("+")}`;
  }

  /** Another device, or a rule of the server. */
  private others(): string {
    const { server, random } = this;
    const mine = server.live().filter(({ blob }) => this.loose.has(blob) && !this.newer.has(blob));
    const message = mine[random(mine.length)];
    if (message === undefined || random(5) === 0) {
      server.change(() => {
        this.arrive(true);
      });
      return "a message arrives";
    }
    const { folders } = server.data;
    const what = random(4);
    server.change((touch) => {
      // Acted on from a row that was read before, nobody can tell it from one that was lost.
      if (what === 0) message.isDead = this.mayComplain = true;
      else if (what === 1) message.folder = folders[random(folders.length)]!.id;
      else message.keywords = random(2) === 0 ? {} : { $flagged: true, $seen: true };
      touch(message);
    });
    return `another device changes ${message.blob}`;
  }

  /** Those with something waiting that names a folder that is not there. */
  private letGoWithout(name: string): void {
    for (const action of this.phone.actions(this.id)) {
      const { folders } = JSON.parse(String(action.change)) as { readonly folders: Readonly<Record<string, string>> };
      if (!Object.values(folders).some((key) => (JSON.parse(key || "[]") as unknown[])[0] === name)) continue;
      this.letGo((JSON.parse(String(action.targets)) as { readonly blob: string }[]).map(({ blob }) => blob));
    }
  }

  private epoch(): string {
    const { server, random } = this;
    const what = random(5);
    this.last = undefined;
    this.mayComplain = true;
    // Of what was done on a page of the server nobody knows the bytes: another epoch may lose it, and say it.
    const unproved = this.phone.actions(this.id).flatMap((action) => (JSON.parse(String(action.targets)) as { readonly id: string; readonly blob: string }[]).filter(({ blob }) => blob === ""));
    this.letGo(unproved.map(({ id }) => server.data.messages.get(id)?.blob ?? ""));
    // Nor is one looked for but where the person saw it: from a row read before it moved, it is lost, and said.
    for (const action of this.phone.actions(this.id)) {
      const { folders } = JSON.parse(String(action.change)) as { readonly folders: Readonly<Record<string, string>> };
      for (const target of JSON.parse(String(action.targets)) as { readonly blob: string; readonly folders: readonly string[] }[]) {
        const message = server.live().find(({ blob }) => blob === target.blob);
        if (message !== undefined && !target.folders.some((id) => folders[id] === folderKey(server.mailboxes(), server.mailboxes().find((one) => one.id === message.folder)!))) this.letGo([target.blob]);
      }
    }
    if (what === 0) {
      server.renew();
      return "another epoch";
    }
    if (what < 3) {
      server.refill();
      this.isLost = true;
      return "the server is filled again";
    }
    if (what === 3 && this.folder("Works") !== "") {
      this.letGoWithout("Works");
      this.letGo([...this.model].filter(([, { folder }]) => folder === "Works").map(([blob]) => blob));
      server.deleteFolder(this.folder("Works"));
      return "a folder is deleted";
    }
    if (this.backup === undefined) return "nothing";
    const now = new Map(server.live().map((message) => [message.blob, textOf(stateOf(server, message))]));
    const had = new Set(server.data.folders.map(({ name }) => name));
    server.restore(this.backup);
    const then = new Map(server.live().map((message) => [message.blob, textOf(stateOf(server, message))]));
    this.letGo([...new Set([...now.keys(), ...then.keys()])].filter((blob) => now.get(blob) !== then.get(blob)));
    for (const name of had) if (this.folder(name) === "") this.letGoWithout(name);
    // What was answered and is not in the copy yet went back too.
    for (const action of this.phone.actions(this.id)) if (action.answered !== null) this.letGo((JSON.parse(String(action.targets)) as { readonly blob: string }[]).map(({ blob }) => blob));
    this.isLost = true;
    return "a backup comes back";
  }

  /** No request takes hours. */
  private async arrived(): Promise<void> {
    for (let n = 0; n < 60; n += 1) await turn();
  }

  private async step(): Promise<string> {
    const { random } = this;
    switch (random(24)) {
      case 20: case 21:
        return this.damage();
      case 22:
        return this.forgetAside();
      case 0: case 1:
        return this.undo();
      case 2: case 3:
        return this.others();
      case 4: case 5:
        this.mode = (["fine", "offline", "lossy"] as const)[random(3)]!;
        if (this.mode === "fine") this.phone.mails.networkChanged();
        return this.mode;
      case 6:
        this.countdown = 1 + random(12);
        this.how = random(2) === 0 ? "before" : "after";
        return `closed ${this.how} ${this.countdown}`;
      case 7:
        if (random(3) > 0) return "nothing";
        return this.epoch();
      case 8:
        this.backup = this.server.copy();
        return "a backup is made";
      case 9:
        await this.phone.pass(random(400_000));
        void this.source.heed?.();
        return "time goes by";
      case 10:
        for (let n = random(60); n > 0; n -= 1) await turn();
        return "it is quiet";
      case 11: {
        const [some] = [...this.model.keys()].slice(random(this.model.size || 1));
        if (some !== undefined && random(3) === 0) this.denied.add(some);
        else this.isBusy = !this.isBusy;
        return this.isBusy ? "the server cannot now" : `the server says no to ${[...this.denied].join()}`;
      }
      case 12:
        await this.arrived();
        await this.phone.pass((1 + random(40)) * 3_600_000);
        void this.source.heed?.();
        return "hours go by";
      case 13:
        // With three, all of it is older than what is kept outside of the Inbox (§7.7).
        if (random(3) > 0 || (this.months += 1) > 2) return "nothing";
        await this.arrived();
        await this.phone.pass(31 * 86_400_000);
        this.hold();
        return "a month goes by";
      case 14:
        if (random(3) > 0) return "nothing";
        await this.phone.close();
        this.hold();
        this.phone.owners = this.phone.owners.map((owner) => ({ ...owner, id: `${owner.id}+` }));
        this.id = `${this.id}+`;
        await this.begin(random(2) === 0);
        return "the person enters again";
      default:
        return this.act();
    }
  }

  async tell(): Promise<void> {
    await this.begin();
    await this.phone.equal(this.id);
    for (let n = 0; n < STEPS; n += 1) {
      const what = await this.step();
      this.told.push(what);
      this.wake();
      await this.look(`${n}. ${what}`);
      if (!this.phone.isDead) continue;
      this.last = undefined;
      this.countdown = Infinity;
      await this.phone.close();
      await this.begin(this.random(2) === 0);
      await this.mended();
      this.told.push("the app opens");
      await this.look(`${n}. the app opens`);
    }
    this.mode = "fine";
    this.isBusy = false;
    this.countdown = Infinity;
    this.phone.mails.networkChanged();
    await this.phone.equal(this.id);
    while (!((await this.source.heed?.()) === true)) await this.phone.pass(3_700_000);
    await this.phone.equal(this.id);
    if (this.sync.copyEpoch !== this.server.epoch) this.wrong.push("the phone did not hear of another epoch");
    this.isLost = false;
    // Whatever was held leaves now, after everything.
    await this.phone.mails.settleHeld(keyOf(this.id), true);
    await this.phone.equal(this.id);
    await this.source.heed?.();
    this.wake();
    await this.source.heed?.();
    await this.look("at the end");
    await this.compare();
  }

  /** The server has what the person did, the screen has what the server has, and nobody did anything else. */
  private async compare(): Promise<void> {
    const { server, wrong } = this;
    const said = this.phone.mails.waiting(keyOf(this.id))?.wrong ?? [];
    if (this.wasRefused && !said.some(({ kind }) => kind === "refused")) wrong.push("something was refused, and nobody said it");
    if (!this.mayComplain && said.length > 0) wrong.push(`nothing went wrong, and it says ${JSON.stringify(said)}`);
    for (const [blob, keywords] of this.newer) {
      const message = server.live().find((one) => one.blob === blob);
      for (const [keyword, value] of keywords) if (message !== undefined && (message.keywords[keyword] === true) !== value) wrong.push(`${blob}: something older won over ${value ? "+" : "-"}${keyword}`);
    }
    for (const what of server.late) wrong.push(`a snooze whose hour had come: ${what}`);
    const there = new Map(server.live().map((message) => [message.blob, textOf(stateOf(server, message))]));
    for (const [blob, model] of this.model) if (there.get(blob) !== textOf(model)) wrong.push(`the server has ${blob} in ${there.get(blob)}, and not in ${textOf(model)}`);
    for (const { name, id } of server.data.folders) {
      const texts = (rows: readonly { readonly id: string; readonly keywords?: unknown }[]): string => JSON.stringify(rows.map((one) => [one.id, Object.keys(one.keywords ?? {}).sort()]).sort());
      const rows = (await this.list(name)) ?? [];
      const here = rows.flatMap(({ messages }) => messages.filter(({ mailboxIds }) => mailboxIds?.[id] === true));
      if (texts(here) !== texts(server.live().filter(({ folder }) => folder === id))) wrong.push(`${name} is not the same on the phone`);
    }
    for (const { blob, what } of server.did) if (!this.allowed.has(`${blob} ${what}`)) wrong.push(`nobody asked for ${blob} ${what}`);
  }
}

const stories: Story[] = [];
afterEach(async () => {
  for (const { phone } of stories.splice(0)) await phone.close();
});

it.each(Array.from({ length: SEEDS }, (_none, n) => FIRST_SEED + n))("whatever happens, the screen says what the person did, and the server gets it: story %i", async (seed) => {
  const story = new Story(seed);
  stories.push(story);
  await story.tell();
  expect(story.wrong.length === 0 ? [] : [...story.wrong.slice(0, 8), "---", ...story.told]).toEqual([]);
}, 120_000);
