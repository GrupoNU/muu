import { safe } from "../reader/files";
import type { AccountRef } from "../state/accounts";
import { StoreError, type Connection } from "../store/db";
import { within, type Timer } from "../store/limit";
import { comesBackAs, type Access, type Keeper, type OpenAside } from "../store/keeper";
import { OwnRows, prepareOwn } from "../store/own";
import type { AccountStore } from "../store/stores";
import { asDraft, readDraft, type DraftFile, type LocalDraft, type Quote } from "./draft";
import type { DraftFiles, DraftFolder, FolderEvent, WritingSettings } from "./draftFiles";

/** A sign-in, as far as its writing cares. */
export interface Writer {
  readonly server: string;
  readonly store: string | undefined;
  readonly accounts: readonly string[];
  /** Sign-ins of the same person before this one, that may have left sealed files. */
  readonly formerly: readonly string[];
  /** Accounts whose writing was taken over without knowing if there was an order: nothing of it leaves by itself. */
  readonly asDrafts: readonly string[];
  /** This is not its first store. */
  readonly isAgain: boolean;
}

export interface OwnDraftsOptions {
  readonly keeper: Keeper;
  /** Where all of this was before there were databases. */
  readonly old: DraftFiles;
  readonly writer: (signInId: string) => Writer | undefined;
  /** Resolves when the record says so. */
  readonly areDrafts: (signInId: string, accountId: string) => Promise<void>;
  /** Of a store that somebody left on entering again: whether its old session still has to be asked, and whether it was. */
  readonly former: (store: string) => "waiting" | "answered" | undefined;
  readonly now: () => number;
  readonly setTimer?: Timer | undefined;
}

interface Place {
  readonly signInId: string;
  readonly account: AccountStore;
  readonly rows: OwnRows;
  /** The folder of the files to attach, as modules/muu-write names it. */
  readonly outgoing: string;
}

/** Something set aside, as the screen tells it. */
export interface KeptApart {
  readonly name: string;
  readonly access: Access;
  /** Whose it was. Only for that person, with their session. */
  readonly address: string | undefined;
  /** The day it ends, once somebody was told. Undefined for what has none. */
  readonly until: number | undefined;
  /** The memory of the phone damaged it. What could be read is among the drafts. */
  readonly isDamaged?: boolean;
}

export interface KeptState {
  readonly apart: readonly KeptApart[];
  /** Sign-ins whose writing cannot be opened now, and why. */
  readonly shut: ReadonlyMap<string, "locked" | "newer" | "failed">;
  /** Something ended its days without its key coming back. It is said once. */
  readonly isLost: boolean;
}

type DraftName = Pick<LocalDraft, "account" | "id">;

const SIGNATURE = "signature";
/** Something that could not be read was erased, and nobody said that they saw it. */
const LOST = "lostWriting";
/** Damaged databases that wait at once, of an account. In one more, the oldest goes, if everything that can be read of it is here. */
export const MOST_DAMAGED = 3;
/** How a row names a file that is in the folder of its account. Any other is still in the old place. */
const HERE = "outgoing/";
/** What is still sealed, of an account that its sign-in does not list. No name of the keeper has a space. */
const SEALED = "sealed ";
/** What the app waits for a database when it opens. One that takes longer comes when it does. */
const OPEN_MS = 5_000;
const TOLD_MS = 30 * 24 * 60 * 60_000;

/**
 * What somebody is writing, in `own.db` of each account (docs/specs/L2-mobile-store.md
 * §4.4, §6.4, §6.5, §8.5).
 *
 * A row does not say whose it is: it belongs to the account whose database it is in, under
 * whichever sign-in has that store now. An account is read when its database opens, which
 * may be long after starting, and is told as an event.
 */
export class OwnDrafts implements DraftFolder {
  private readonly places = new Map<string, Place>();
  private readonly opening = new Map<string, Promise<Place>>();
  private readonly listeners = new Set<(event: FolderEvent) => void>();
  private readonly flushes: ((account: Pick<AccountRef, "signInId" | "accountId">) => Promise<void>)[] = [];
  private readonly gone = new Set<string>();
  /** Accounts with something that is on the phone and could not be read. */
  private readonly unread = new Set<string>();
  private readonly watchers = new Set<() => void>();
  private kept: KeptState = { apart: [], shut: new Map(), isLost: false };
  /** One at a time: accounts of one sign-in share the old folder. */
  private moving: Promise<unknown> = Promise.resolve();
  private wanted: ReadonlySet<string> | undefined;

  constructor(private readonly options: OwnDraftsOptions) {
    options.keeper.watch({
      closing: async (signInId, accountId) => {
        await Promise.all(this.flushes.map((flush) => flush({ signInId, accountId })));
      },
      closed: (signInId, accountId, isErased) => {
        for (const [key, place] of this.places) {
          if (place.signInId === signInId && (accountId === undefined || place.account.id === accountId)) this.places.delete(key);
        }
        if (isErased) this.gone.add(signInId);
        this.tell(isErased ? { kind: "erased", signInId } : { kind: "closed", signInId, accountId });
        if (this.kept.apart.length > 0) {
          // Off the screen now. What may be said of it is known when the records say who is left.
          this.keep({ apart: this.kept.apart.map((one) => ({ ...one, access: "waiting", address: undefined })) });
          void this.lookApart();
        }
      },
      settled: (signInId) => {
        void this.settled(signInId);
      },
    });
  }

  readonly subscribe = (listener: (event: FolderEvent) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly beforeClosing = (flush: (account: Pick<AccountRef, "signInId" | "accountId">) => Promise<void>): void => {
    this.flushes.push(flush);
  };

  /** What is on the phone and not among the drafts. */
  readonly getKept = (): KeptState => this.kept;
  readonly subscribeKept = (listener: () => void): (() => void) => {
    this.watchers.add(listener);
    return () => this.watchers.delete(listener);
  };

  private tell(event: FolderEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private keep(change: Partial<KeptState>): void {
    this.kept = { ...this.kept, ...change };
    for (const listener of this.watchers) listener();
  }

  // -------------------------------------------------------------------------
  // opening
  // -------------------------------------------------------------------------

  /** Opens what can be opened. The drafts come as events, also those of an account that opens later. */
  async load(signInIds: readonly string[]): Promise<readonly LocalDraft[]> {
    this.wanted = new Set(signInIds);
    const opened = await Promise.all(signInIds.map((id) => this.openAll(id)));
    // A picture that waits for a draft that could not be read stays.
    if (opened.every(Boolean)) await this.tidyCamera().catch(() => undefined);
    await within(this.lookApart(), OPEN_MS, undefined, this.options.setTimer);
    return [];
  }

  /** True when all of its accounts opened. */
  private async openAll(signInId: string): Promise<boolean> {
    const { keeper, writer } = this.options;
    const accounts = writer(signInId)?.accounts ?? [];
    let why: "locked" | "newer" | "failed" | undefined;
    for (const accountId of accounts) {
      try {
        const place = this.placeIfWritten({ signInId, accountId });
        if ((await within(place, OPEN_MS, "late", this.options.setTimer)) === "late") {
          why = "failed";
          // It opens in the end, or it says why not.
          void place.then(() => this.openAll(signInId), () => undefined);
        } else if (this.unread.has(keyOf({ signInId, accountId }))) why = "failed";
      } catch (error) {
        const trouble = error instanceof StoreError ? error.trouble : "unknown";
        if (trouble !== "closed") why = trouble === "newer" ? "newer" : "failed";
        else if (keeper.locked(signInId)) why = "locked";
      }
    }
    const shut = new Map(this.kept.shut);
    if (why === undefined) shut.delete(signInId);
    else shut.set(signInId, why);
    this.keep({ shut });
    return why === undefined && !keeper.locked(signInId);
  }

  /** Its session answered. Not before the app asked for what it had. */
  async settled(signInId: string): Promise<void> {
    if (this.wanted === undefined) return;
    await this.openAll(signInId);
    await this.bringBack(signInId);
    await this.lookApart();
  }

  private placeOf(account: Pick<AccountRef, "signInId" | "accountId">): Promise<Place> {
    if (this.gone.has(account.signInId)) return Promise.reject(new Error("The account is not on this phone any more."));
    const key = keyOf(account);
    const known = this.places.get(key);
    if (known !== undefined) return Promise.resolve(known);
    const running = this.opening.get(key);
    if (running !== undefined) return running;
    const opening = this.open(account).finally(() => this.opening.delete(key));
    this.opening.set(key, opening);
    return opening;
  }

  /** Undefined for an account that nobody wrote with on this phone: it gets its database with its first letter. */
  private async placeIfWritten(account: Pick<AccountRef, "signInId" | "accountId">): Promise<Place | undefined> {
    const { keeper, old, writer } = this.options;
    if (!(await keeper.isWritten(account.signInId, account.accountId))) {
      if (keeper.locked(account.signInId)) throw new StoreError("closed");
      const there = new Set(await old.files.list(""));
      const folders = [account.signInId, ...(writer(account.signInId)?.formerly ?? [])];
      if (!folders.some((id) => there.has(safe(id)))) return undefined;
    }
    return this.placeOf(account);
  }

  private async open({ signInId, accountId }: Pick<AccountRef, "signInId" | "accountId">): Promise<Place> {
    const { keeper } = this.options;
    const { account, own } = await keeper.open(signInId, accountId);
    await prepareOwn(own);
    const place: Place = { signInId, account, rows: new OwnRows(own), outgoing: outgoingOf(account) };
    const turn = this.moving.then(() => this.moveIn(place));
    this.moving = turn.catch(() => undefined);
    await turn;
    await this.calmDown(place);
    const drafts = await this.read(place);
    // It may have been closed since, and then these are nobody's to show.
    if (keeper.openNow(signInId, accountId) !== own) throw new StoreError("closed");
    this.places.set(keyOf({ signInId, accountId }), place);
    this.tell({ kind: "opened", drafts });
    return place;
  }

  /** What was taken over without knowing whether there was an order to erase it does not leave by itself. */
  private async calmDown({ signInId, account, rows }: Place): Promise<void> {
    if (this.options.writer(signInId)?.asDrafts.includes(account.id) !== true) return;
    for (const { id, data } of await rows.drafts()) {
      const stored = parse(data);
      if (stored !== undefined) await rows.put(id, JSON.stringify(asDraft(stored)));
    }
    await this.options.areDrafts(signInId, account.id);
  }

  private async read(place: Place): Promise<readonly LocalDraft[]> {
    const drafts: LocalDraft[] = [];
    for (const { data } of await place.rows.drafts()) {
      const draft = this.fromRow(data, place);
      // One that this app cannot read stays where it is. A later one may.
      if (draft !== undefined) drafts.push(draft);
      else this.unread.add(keyOf({ signInId: place.signInId, accountId: place.account.id }));
    }
    return drafts;
  }

  private fromRow(data: string, { signInId, account, outgoing }: Pick<Place, "signInId" | "account" | "outgoing">): LocalDraft | undefined {
    const stored = parse(data);
    const server = this.options.writer(signInId)?.server;
    if (stored === undefined || server === undefined) return undefined;
    return readDraft({
      ...stored,
      version: 1,
      account: { server, signInId, accountId: account.id },
      files: stored.files.map((file) => (file.copy?.startsWith(HERE) === true ? { ...file, copy: `${outgoing}/${file.copy.slice(HERE.length)}` } : file)),
    });
  }

  // -------------------------------------------------------------------------
  // the engine's
  // -------------------------------------------------------------------------

  async prepare(account: AccountRef): Promise<void> {
    await this.placeOf(account);
  }

  async save(draft: LocalDraft): Promise<void> {
    const place = await this.placeOf(draft.account);
    await place.rows.put(draft.id, toRow(draft, place.outgoing));
  }

  async saveQuote({ account, id }: DraftName, quote: Quote): Promise<void> {
    await (await this.placeOf(account)).rows.putQuote(id, JSON.stringify(quote));
  }

  async quote({ account, id }: DraftName): Promise<Quote | undefined> {
    const text = await (await this.placeOf(account)).rows.quote(id);
    return text === undefined ? undefined : (JSON.parse(text) as Quote);
  }

  copyPath({ account, id }: DraftName, fileId: string): string {
    const place = this.places.get(keyOf(account));
    if (place === undefined) throw new StoreError("closed");
    return `${place.outgoing}/${safe(id)}/${safe(fileId)}`;
  }

  cameraPath(fileId: string): string {
    return this.options.old.cameraPath(fileId);
  }

  size(path: string): Promise<number> {
    return this.options.old.size(path);
  }

  move(from: string, to: string): Promise<void> {
    return this.options.old.move(from, to);
  }

  eraseCopy(path: string): Promise<void> {
    return this.options.old.eraseCopy(path);
  }

  async remove({ account, id }: DraftName): Promise<void> {
    if (this.gone.has(account.signInId)) return;
    const place = await this.placeOf(account);
    // The draft first: without it, the rest is nobody's.
    await place.rows.remove(id);
    await this.options.old.files.erase(`${place.outgoing}/${safe(id)}`);
  }

  async loadOf(signInId: string): Promise<readonly LocalDraft[]> {
    const places = [...this.places.values()].filter((place) => place.signInId === signInId);
    return (await Promise.all(places.map((place) => this.read(place)))).flat();
  }

  isOf(account: AccountRef, address: string): boolean {
    const place = this.places.get(keyOf(account));
    return place === undefined || sameText(place.account.address, address);
  }

  async settings(signInId: string): Promise<WritingSettings> {
    const signatures: Record<string, string> = {};
    for (const accountId of this.options.writer(signInId)?.accounts ?? []) {
      const text = await this.placeIfWritten({ signInId, accountId }).then((place) => place?.rows.setting(SIGNATURE)).catch(() => undefined);
      if (text !== undefined) signatures[accountId] = text;
    }
    return { signatures };
  }

  async setSignature(signInId: string, accountId: string, text: string | undefined): Promise<void> {
    await (await this.placeOf({ signInId, accountId })).rows.setSetting(SIGNATURE, text);
  }

  /**
   * There is an order: nothing can be written in its name any more. What was sealed before
   * there were databases goes here, and the databases with their store. True when nothing is left.
   */
  async erase(signInId: string): Promise<boolean> {
    this.gone.add(signInId);
    this.tell({ kind: "erased", signInId });
    const { old, writer } = this.options;
    const gone = await Promise.all([signInId, ...(writer(signInId)?.formerly ?? [])].map((id) => old.erase(id)));
    return gone.every(Boolean);
  }

  // -------------------------------------------------------------------------
  // from the sealed files
  // -------------------------------------------------------------------------

  /**
   * Brings in what was sealed one file at a time (§8.5). Each draft is written, read back
   * and only then its file erased; whatever fails stays where it is, for the next start.
   */
  private async moveIn(place: Place): Promise<void> {
    const { old, writer } = this.options;
    const { signInId, account, rows } = place;
    const folders = [signInId, ...(writer(signInId)?.formerly ?? [])];
    // First, before anything tidies the old folder: files that did not get to follow their draft.
    for (const { data } of await rows.drafts()) await this.followFiles(place, data, folders);
    const there = new Set(await old.files.list(""));
    let isEmpty = true;
    for (const id of folders.filter((one) => there.has(safe(one)))) {
      for (const draft of await old.loadOf(id)) {
        if (draft.account.accountId !== account.id) continue;
        try {
          // One that cannot be read now may be read later. One that is not there: sending says so.
          const quote = draft.quoted === true ? await old.quote(draft) : undefined;
          // The file may be older than what became of it in another store: it was called back,
          // or sent. An old text never leaves by itself.
          const data = this.rowOf(writer(signInId)?.isAgain === true ? asDraft(draft) : draft, place);
          const isHere = await rows.takeIn({ id: draft.id, data, state: String(draft.edits), quote: quote === undefined ? undefined : JSON.stringify(quote) });
          if (isHere && !(await this.followFiles(place, data, [id]))) continue;
          await old.remove(draft);
        } catch {
          // It stays where it is, and holds up none of the others.
        }
      }
      await this.moveSettings(id, account.id, rows).catch(() => undefined);
      await old.eraseIfEmpty(id).catch(() => undefined);
      isEmpty &&= !(await old.files.list("")).includes(safe(id));
      const left = await old.unreadable(id);
      if (left > 0) this.unread.add(keyOf({ signInId, accountId: account.id }));
    }
    await rows.forgetLooseQuotes();
    if (isEmpty) await this.tidyOutgoing(place).catch(() => undefined);
  }

  /** The files of a draft go where it went. True when none is left behind. */
  private async followFiles({ outgoing }: Pick<Place, "outgoing">, data: string, folders: readonly string[]): Promise<boolean> {
    const { files } = this.options.old;
    const stored = parse(data);
    let whole = true;
    for (const file of stored?.files ?? []) {
      if (stored === undefined || file.copy?.startsWith(HERE) !== true) continue;
      const target = `${outgoing}/${file.copy.slice(HERE.length)}`;
      if ((await files.size(target)) >= 0) continue;
      for (const id of folders) {
        const source = `${safe(id)}/${safe(stored.id)}.files/${safe(file.id)}`;
        if ((await files.size(source)) < 0) continue;
        await files.move(source, target).catch(() => {
          whole = false;
        });
      }
    }
    return whole;
  }

  private async moveSettings(from: string, accountId: string, rows: OwnRows): Promise<void> {
    const { old } = this.options;
    const settings = await old.storedSettings(from);
    if (settings === undefined) return;
    const { [accountId]: signature, ...others } = settings.signatures;
    if (signature !== undefined) await rows.takeInSetting(SIGNATURE, signature);
    if (Object.keys(others).length === 0) await old.forgetSettings(from);
    else if (signature !== undefined) await old.saveSettings(from, { signatures: others });
  }

  /** Files of no draft. Only when nothing is on its way from anywhere, that brings its files first. */
  private async tidyOutgoing({ rows, outgoing }: Place): Promise<void> {
    const { keeper, old } = this.options;
    const names = await old.files.list(outgoing);
    if (names.length === 0 || (await keeper.asides()).length > 0) return;
    const known = new Set((await rows.drafts()).map(({ id }) => safe(id)));
    for (const name of names) if (!known.has(name)) await old.files.erase(`${outgoing}/${name}`);
  }

  private async tidyCamera(): Promise<void> {
    const { old } = this.options;
    const awaited = new Set<string>();
    for (const place of this.places.values()) {
      for (const { files } of await this.read(place)) for (const file of files) if (file.awaited !== undefined) awaited.add(file.awaited);
    }
    for (const name of await old.files.list("camera")) if (!awaited.has(`camera/${name}`)) await old.eraseCopy(`camera/${name}`);
  }

  // -------------------------------------------------------------------------
  // what was set aside
  // -------------------------------------------------------------------------

  /** What was missing is there again: what was set aside for it comes back by itself. */
  private async bringBack(signInId: string): Promise<void> {
    const { keeper, former } = this.options;
    /** Of each account, those that are damaged and have nothing more to give. */
    const spent = new Map<Place, { readonly name: string; readonly since: number }[]>();
    // The newest first: a letter may be in several that are damaged, and its last state is there.
    for (const aside of [...(await keeper.asides().catch(() => []))].sort((a, b) => b.since - a.since)) {
      const { name, store } = aside;
      if (former(store) === "waiting" || !(await keeper.mayOpen(name))) continue;
      // Before the line: what is inside of it cannot wait for its turn.
      for (const accountId of this.options.writer(signInId)?.accounts ?? []) await this.placeOf({ signInId, accountId }).catch(() => undefined);
      const brought: LocalDraft[] = [];
      let gives: Place | undefined;
      const work = async (open: OpenAside): Promise<boolean> => {
        let isEmpty = open.whole;
        const placeFor = (address: string): Place | undefined => [...this.places.values()].find((one) => one.signInId === signInId && sameText(one.account.address, address));
        // It does not open: there is nothing in it for anybody.
        if (isDamaged(aside) && open.isBroken) gives = placeFor(open.address);
        for (const { account, own } of open.accounts) {
          await prepareOwn(own);
          const rows = rowsOf(own, open.aside);
          const place = placeFor(account.address);
          let isLeft = false;
          const drafts = await rows.drafts();
          // Some of it cannot be read. It stays there for its days, and is told.
          if (rows.unreadable > 0) isEmpty = false;
          for (const { id } of drafts) {
            // From one that cannot be changed any more they do not leave. Once is enough.
            if (isDamaged(open.aside) && (await place?.rows.took(id)) !== undefined) continue;
            const draft = place === undefined ? undefined : await this.takeFrom({ rows, outgoing: outgoingOf(account) }, id, place, this.comesBack(open, signInId));
            if (draft === undefined) {
              isEmpty = false;
              isLeft = true;
            } else if (draft !== "gone") brought.push(draft);
          }
          if (isDamaged(aside) && !isLeft && !rows.isUnsure) gives = place;
          const signature = await rows.setting(SIGNATURE).catch(() => undefined);
          if (place !== undefined && signature !== undefined) await place.rows.takeInSetting(SIGNATURE, signature);
        }
        return isEmpty;
      };
      const isEmpty = await keeper.withAside(name, work).catch(() => false);
      if (brought.length > 0) this.tell({ kind: "opened", drafts: brought });
      if (isEmpty) await keeper.emptied(name).catch(() => false);
      else if (gives !== undefined) spent.set(gives, [...(spent.get(gives) ?? []), aside]);
    }
    for (const [place, asides] of spent) {
      const over = [...asides].sort((a, b) => a.since - b.since).slice(0, -MOST_DAMAGED);
      // Said first, and on the disk until somebody sees it.
      if (over.length > 0) await place.rows.setSetting(LOST, "1").catch(() => over.splice(0));
      for (const { name } of over) await keeper.emptied(name).catch(() => false);
    }
  }

  /** The person saw that something was lost. */
  async sawLost(): Promise<void> {
    for (const { rows } of this.places.values()) await rows.setSetting(LOST, undefined).catch(() => undefined);
    this.options.keeper.lostForGood = false;
    await this.lookApart();
  }

  private comesBack({ aside }: OpenAside, signInId: string): (draft: LocalDraft) => LocalDraft {
    const { writer, former, now } = this.options;
    const asked = aside.store !== "" && (writer(signInId)?.store === aside.store || former(aside.store) === "answered");
    return comesBackAs(aside, now(), asked) === "itWas" ? (draft) => draft : asDraft;
  }

  /**
   * Moves one draft from what was set aside to an account that is open. Its files go first,
   * and the row in the other place last: wherever this is cut, it is whole in one of them.
   */
  private async takeFrom(from: Pick<Place, "rows" | "outgoing">, id: string, to: Place, change: (draft: LocalDraft) => LocalDraft): Promise<LocalDraft | "gone" | undefined> {
    const { files } = this.options.old;
    const data = (await from.rows.drafts()).find((row) => row.id === id)?.data ?? "";
    const stored = parse(data);
    const read = this.fromRow(data, to);
    if (stored === undefined || read === undefined) return undefined;
    const quote = await from.rows.quote(id);
    // Another state of the same one can be there: a sealed file that could not be erased goes in
    // again when its store is another. Nobody knows which one the person wants, so both stay.
    // The state is the one it had where it was: what it is here may have changed on the way, or since.
    const state = String(stored.edits);
    const took = await to.rows.took(id);
    const name = took === undefined || took === state ? id : `${id}-${stored.edits}`;
    const renamed = (rest: string): string => (name === id ? rest : `${safe(name)}/${rest.slice(rest.indexOf("/") + 1)}`);
    const own = change(read);
    const draft: LocalDraft =
      name === id
        ? own
        : {
            ...asCopy(own),
            id: name,
            files: own.files.map((file) => (file.copy?.startsWith(`${to.outgoing}/`) === true ? { ...file, copy: `${to.outgoing}/${renamed(file.copy.slice(to.outgoing.length + 1))}` } : file)),
          };
    const moved: string[] = [];
    let isHere: boolean;
    try {
      for (const file of stored.files) {
        if (file.copy?.startsWith(HERE) !== true) continue;
        const rest = file.copy.slice(HERE.length);
        if ((await files.size(`${from.outgoing}/${rest}`)) < 0) continue;
        await files.move(`${from.outgoing}/${rest}`, `${to.outgoing}/${renamed(rest)}`);
        moved.push(rest);
      }
      isHere = await to.rows.takeIn({ id: name, data: toRow(draft, to.outgoing), quote, state });
    } catch (error) {
      // There was no room for the row. Its files go back to it: the person may choose another account.
      for (const rest of moved) await files.move(`${to.outgoing}/${renamed(rest)}`, `${from.outgoing}/${rest}`).catch(() => undefined);
      throw error;
    }
    await from.rows.remove(id);
    // Taken in before, it is as it is there now; or it was sent or thrown away since.
    const here = isHere ? (await to.rows.drafts()).find((row) => row.id === name) : undefined;
    return (here === undefined ? undefined : this.fromRow(here.data, to)) ?? "gone";
  }

  /** What there is to tell the person about. */
  async lookApart(): Promise<void> {
    const { keeper, former } = this.options;
    const apart: KeptApart[] = [];
    for (const aside of await keeper.asides().catch(() => [])) {
      const { name, store, shown } = aside;
      const { access, address } = await keeper.access(name).catch(() => ({ access: "waiting" as const, address: undefined }));
      apart.push({
        name,
        address,
        access: access === "open" && former(store) === "waiting" ? "waiting" : access,
        until: (shown === 0 ? this.options.now() : shown) + TOLD_MS,
        ...(isDamaged(aside) ? { isDamaged: true } : {}),
      });
    }
    for (const signInId of this.wanted ?? []) {
      if ((await this.strays(signInId).catch(() => [])).length > 0) apart.push({ name: SEALED + signInId, address: undefined, access: "open", until: undefined });
    }
    const lost = await Promise.all([...this.places.values()].map(({ rows }) => rows.setting(LOST).catch(() => undefined)));
    this.keep({ apart, isLost: keeper.lostForGood || lost.some((one) => one !== undefined) });
  }

  /**
   * Sealed before there were databases, in an account that the sign-in does not list any more:
   * there is no database for it to move to. It waits here, for whoever has the session.
   */
  private async strays(signInId: string): Promise<readonly { readonly from: string; readonly draft: LocalDraft }[]> {
    const { keeper, old, writer } = this.options;
    const { accounts, formerly } = writer(signInId) ?? {};
    if (accounts === undefined || formerly === undefined || !keeper.isValid(signInId)) return [];
    const there = new Set(await old.files.list(""));
    const found: { from: string; draft: LocalDraft }[] = [];
    for (const from of [signInId, ...formerly].filter((id) => there.has(safe(id)))) {
      for (const draft of await old.loadOf(from)) {
        if (accounts.includes(draft.account.accountId)) continue;
        // It left. What was still to do was to take away its earlier copies, in a mailbox that is not there.
        if (isSent(draft)) await old.remove(draft).catch(() => undefined);
        else found.push({ from, draft });
      }
    }
    return found;
  }

  private async takeStray(signInId: string, id: string, to: AccountRef): Promise<boolean> {
    const { old } = this.options;
    const target = await this.placeOf(to);
    const stray = (await this.strays(signInId)).find(({ draft }) => draft.id === id);
    if (stray === undefined) return false;
    const { from, draft } = stray;
    const quote = draft.quoted === true ? await old.quote(draft) : undefined;
    const data = this.rowOf(asNew(draft), target);
    const isHere = await target.rows.takeIn({ id, data, state: String(draft.edits), quote: quote === undefined ? undefined : JSON.stringify(quote) });
    if (isHere && !(await this.followFiles(target, data, [from]))) return false;
    await old.remove(draft);
    const taken = isHere ? this.fromRow(data, target) : undefined;
    if (taken !== undefined) this.tell({ kind: "opened", drafts: [taken] });
    await this.lookApart();
    return taken !== undefined;
  }

  /** The row of a sealed draft, with its files named as they will be. */
  private rowOf(draft: LocalDraft, { outgoing }: Pick<Place, "outgoing">): string {
    const files = draft.files.map((file) => (file.copy === undefined ? file : { ...file, copy: `${outgoing}/${safe(draft.id)}/${safe(file.id)}` }));
    return toRow({ ...draft, files }, outgoing);
  }

  /** The person asks for the key to be looked for again. */
  async tryAgain(): Promise<void> {
    for (const signInId of this.wanted ?? []) await this.bringBack(signInId);
    await this.lookApart();
  }

  /** The notice is on the screen. */
  async told(): Promise<void> {
    for (const { name } of this.kept.apart) if (!name.startsWith(SEALED)) await this.options.keeper.told(name);
  }

  /** The messages in something set aside, for whoever may see it. They name no account that can send. */
  async readApart(name: string): Promise<readonly LocalDraft[]> {
    if (name.startsWith(SEALED)) return (await this.strays(name.slice(SEALED.length))).map(({ draft }) => draft);
    return this.options.keeper.withAside(name, async ({ aside, accounts }) => {
      if (this.options.former(aside.store) === "waiting") throw new StoreError("closed");
      const drafts: LocalDraft[] = [];
      for (const { account, own } of accounts) {
        await prepareOwn(own);
        const here = [...this.places.values()].filter((one) => sameText(one.account.address, account.address));
        for (const { id, data } of await rowsOf(own, aside).drafts()) {
          // Among the drafts already, and could not leave from here.
          if (isDamaged(aside) && (await Promise.all(here.map(({ rows }) => rows.took(id)))).some((took) => took !== undefined)) continue;
          const stored = parse(data);
          const draft = stored === undefined ? undefined : readDraft({ ...stored, version: 1, account: { server: "", signInId: "", accountId: account.id } });
          if (draft !== undefined && !isSent(draft)) drafts.push(draft);
        }
      }
      return drafts;
    });
  }

  /** The person takes one of them to an account of this phone, to go on with it as a draft. */
  async takeApart(name: string, id: string, to: AccountRef): Promise<boolean> {
    if (name.startsWith(SEALED)) return this.takeStray(name.slice(SEALED.length), id, to);
    const target = await this.placeOf(to);
    const taken = await this.options.keeper.withAside(name, async ({ aside, accounts, whole }) => {
      if (this.options.former(aside.store) === "waiting") throw new StoreError("closed");
      let draft: LocalDraft | "gone" | undefined;
      let left = 0;
      for (const { account, own } of accounts) {
        const rows = rowsOf(own, aside);
        const change = sameText(account.address, target.account.address) ? asDraft : asNew;
        if ((await toWrite(rows)).includes(id)) draft ??= await this.takeFrom({ rows, outgoing: outgoingOf(account) }, id, target, change);
        left += (await toWrite(rows)).length;
      }
      return { draft, isEmpty: whole && left === 0 };
    });
    if (typeof taken.draft === "object") this.tell({ kind: "opened", drafts: [taken.draft] });
    if (taken.isEmpty) await this.options.keeper.emptied(name);
    await this.lookApart();
    return typeof taken.draft === "object";
  }

  /** The person erases one of them, or all of it. For all of it no session is needed. */
  async eraseApart(name: string, id?: string): Promise<boolean> {
    if (name.startsWith(SEALED)) {
      for (const { draft } of await this.strays(name.slice(SEALED.length))) if (id === undefined || draft.id === id) await this.options.old.remove(draft);
      await this.lookApart();
      return this.kept.apart.every((one) => id !== undefined || one.name !== name);
    }
    const isEmpty =
      id === undefined ||
      (await this.options.keeper.withAside(name, async ({ aside, accounts, whole }) => {
        let left = 0;
        for (const { account, own } of accounts) {
          const rows = rowsOf(own, aside);
          if ((await rows.drafts()).some((row) => row.id === id)) {
            await rows.remove(id);
            await this.options.old.files.erase(`${outgoingOf(account)}/${safe(id)}`);
          }
          left += (await toWrite(rows)).length;
        }
        return whole && left === 0;
      }));
    const gone = !isEmpty || (await this.options.keeper.eraseAside(name));
    await this.lookApart();
    return gone;
  }
}

const keyOf = ({ signInId, accountId }: Pick<AccountRef, "signInId" | "accountId">): string => `${signInId} ${accountId}`;
const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The folder of an account, as modules/muu-write names it: from the one of all the stores. */
const outgoingOf = ({ folder }: AccountStore): string => `mail/${folder.slice(folder.lastIndexOf("/mail/") + "/mail/".length)}/outgoing`;

const isDamaged = ({ reason }: Pick<OpenAside["aside"], "reason">): boolean => reason === "damaged";
const rowsOf = (own: Connection, aside: OpenAside["aside"]): OwnRows => new OwnRows(own, isDamaged(aside));

const isSent = ({ sending }: Pick<LocalDraft, "sending">): boolean => sending?.stage === "gone";

/** Without those that were sent, that only had earlier copies to take away. One that does not parse counts: nobody knows. */
const toWrite = async (rows: OwnRows): Promise<readonly string[]> =>
  (await rows.drafts()).filter(({ data }) => !isSent(parse(data) ?? {})).map(({ id }) => id);

type Stored = LocalDraft & { readonly files: readonly DraftFile[] };

/** A row as it is, without saying whose it is. */
function parse(data: string): Stored | undefined {
  try {
    const raw = JSON.parse(data) as Partial<Stored> | null;
    return typeof raw?.id === "string" && Array.isArray(raw.files) ? (raw as Stored) : undefined;
  } catch {
    return undefined;
  }
}

/** Without its account, which is the one of the database, and with its files named from its folder. */
function toRow({ account: _account, ...draft }: LocalDraft, outgoing: string): string {
  return JSON.stringify({
    ...draft,
    version: 2,
    files: draft.files.map((file) => (file.copy?.startsWith(`${outgoing}/`) === true ? { ...file, copy: HERE + file.copy.slice(outgoing.length + 1) } : file)),
  });
}

/**
 * Another state of a draft that is here too. The copy on the server is the other's: whoever
 * throws this one away, or saves it, does nothing to that.
 */
function asCopy(draft: LocalDraft): LocalDraft {
  const { saved: _saved, creating: _creating, old: _old, refile: _refile, sending: _sending, changedElsewhere: _changed, ...rest } = asDraft(draft);
  return rest;
}

/** In another mailbox nothing of it is on the server: neither its copies, nor its files, nor who it was from. */
function asNew(draft: LocalDraft): LocalDraft {
  const { identityId: _identity, saved: _saved, creating: _creating, old: _old, refile: _refile, sending: _sending, changedElsewhere: _changed, ...rest } = draft;
  return {
    ...rest,
    edits: draft.edits + 1,
    files: draft.files.map(({ blobId, ...file }) => (blobId !== undefined && file.copy === undefined ? { ...file, problem: "gone" as const } : file)),
  };
}
