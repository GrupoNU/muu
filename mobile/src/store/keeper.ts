import { openDatabase, StoreError, type Connection, type Driver, type Kind } from "./db";
import { within, type Timer } from "./limit";
import { rescueActions, type Damaged } from "./rescue";
import type { AccountStore, Aside, AsideReason, OpenedStore, Order, OrderReason, Stores, Targets } from "./stores";

const DAY_MS = 24 * 60 * 60_000;
/** Before this, an account that is not listed may be a hiccup of its server. */
const NOT_LISTED_MS = 60_000;
/** Without an answer to a valid session, the downloaded copy goes. */
export const COPY_DAYS = 90;
/** What was set aside: after telling somebody, and at the most. */
const TOLD_DAYS = 30;
const USED_DAYS = 3;
export const MOST_DAYS = 90;
const WEEK_MS = 7 * DAY_MS;
/** A copy that is damaged is filled again so many times in a week. One more is a memory that is dying. */
const REFILLS = 2;
/** What a connection has to end what it is doing, and whoever writes in it to say the last of it. */
const CLOSE_MS = 2_000;

/** A sign-in of the phone, as far as its store cares. */
export interface Owner {
  readonly id: string;
  /** The name of its store. */
  readonly store?: string | undefined;
  readonly server: string;
  /** The address that signed in. */
  readonly address: string;
  /** The last answer to its session when it was valid. */
  readonly validAt?: number | undefined;
  /** Its session is over. */
  readonly ended: boolean;
  /** The accounts that its session listed last. */
  readonly accounts?: readonly ListedAccount[] | undefined;
  /** When the copy of each account was found damaged, by its id. */
  readonly damaged?: Damages | undefined;
  /** An order to erase could still come: its server knows the session, and is asked. */
  readonly canHear: boolean;
}

export type Damages = Readonly<Record<string, readonly number[]>>;

export interface ListedAccount {
  readonly id: string;
  readonly address: string;
}

/** `own.db` of an account, open. */
export interface OpenAccount {
  readonly account: AccountStore;
  readonly own: Connection;
}

/** `mail.db` of an account, open: one connection that writes, and one that reads. */
export interface OpenMail {
  readonly account: AccountStore;
  readonly writer: Connection;
  readonly reader: Connection;
}

/** Whoever writes in the stores. */
export interface KeeperListener {
  /** About to be closed, and nobody ordered to erase it: the last chance to write what is only in memory. */
  readonly closing?: (signInId: string, accountId: string) => Promise<void>;
  /** Nothing of it may be on the screen any more. Without an account: the whole sign-in. `isErased`: by an order. */
  readonly closed?: (signInId: string, accountId: string | undefined, isErased: boolean) => void;
  /** Its session answered, or it is new: what can be open can be opened. */
  readonly settled?: (signInId: string) => void;
}

/** Who keeps the copies equal to their servers. Told before anything is closed or erased, and not waited for. */
export interface CopiesListener {
  /** From here on nothing may be asked nor written for them. Without an account: all those of the sign-in. */
  readonly leaving?: (signInId: string, accountId?: string) => void;
  /** It goes, and may begin again from nothing. */
  readonly erasing?: (signInId: string, accountId: string) => void;
  /** `own.db` was closed, to look at it. `isNew`: it was damaged, and there is another one, that is empty. */
  readonly reopened?: (signInId: string, accountId: string, isNew: boolean) => void;
  /** Whoever was told that a database was busy can ask for it again. */
  readonly available?: (signInId: string, accountId: string) => void;
}

/** An order on its way. */
export interface Erasure extends Targets {
  /** Undefined when it could not be written down. It is carried out all the same. */
  readonly id?: string | undefined;
  /** It could not be known what else it reaches. This looks again. */
  readonly rest?: (() => Promise<Targets>) | undefined;
}

export interface KeeperOptions {
  readonly stores: Stores;
  /** How a database is opened. Without one there is only room for folders and keys. */
  readonly driver?: Driver | undefined;
  /** A phone with little memory: what the databases remember is less. */
  readonly small?: boolean;
  readonly random: () => string;
  readonly now: () => number;
  readonly setTimer?: Timer | undefined;
  /** The sign-ins there are now. */
  readonly owners: () => readonly Owner[];
  /** Resolves when the record of the sign-in says so. `again`: it had another store before. */
  readonly remember: (signInId: string, change: { readonly store?: string; readonly validAt?: number; readonly again?: true; readonly damaged?: Damages }) => Promise<void>;
}

/**
 * What may be done with something set aside by whoever is holding the phone. `waiting`: its
 * account is here, and its server did not answer yet. `lost`: this phone cannot open it now.
 */
export type Access = "open" | "waiting" | "signIn" | "lost";

/** Something set aside, open, with the accounts that opened. */
export interface OpenAside {
  readonly aside: Aside;
  readonly accounts: readonly OpenAccount[];
  /** Every account of it opened. */
  readonly whole: boolean;
  /** Whose it was, also when none opened. */
  readonly address: string;
  /** None opened, and because of what is in them: not one that may open another day. */
  readonly isBroken: boolean;
}

interface Held {
  readonly signInId: string;
  readonly account: AccountStore;
  readonly connections: readonly [Connection, ...Connection[]];
}

/** A database on its way out. Nobody gets it any more. */
interface Closing {
  readonly signInId: string;
  readonly accountId: string;
  /** Resolves when it is over: whether it closed. */
  readonly over: Promise<boolean>;
  /** Somebody waited for it already, for as long as anybody does. */
  isLate: boolean;
}

/** It is not to be opened now, and nothing is wrong with it. */
class Closed extends StoreError {
  constructor() {
    super("closed");
  }
}

/**
 * Decides about the stores of the phone: which one belongs to whom, and what becomes of
 * the ones that belong to nobody.
 *
 * What somebody was writing is erased only by an order: of its server, of the person, or
 * of the terms that the person was told. Whatever is only deduced sets it aside. A step
 * that fails leaves things as they were, for the next start.
 */
export class Keeper {
  /** Sign-ins whose session was answered as valid since the app started. */
  private readonly valid = new Set<string>();
  /** Accounts that their session did not list, and since when, by sign-in and id. */
  private readonly missing = new Map<string, number>();
  /**
   * By how much the phone's clock is ahead of the server of each sign-in, when it is a day
   * or more. Never above zero.
   */
  private readonly clocks = new Map<string, number>();
  /** The databases that are open, by sign-in and account. */
  private readonly held = new Map<string, Held>();
  /** Sign-ins whose store is on its way to another. */
  private readonly released = new Set<string>();
  private listener: KeeperListener = {};
  private copies: CopiesListener = {};
  /**
   * Those that were asked to close and did not end yet, by the same names. Until they do, nothing
   * is opened over their files nor deleted: when one closes, SQLite writes there and deletes there.
   */
  private readonly closing = new Map<string, Closing>();
  /** Those that did not open the last time that somebody asked. */
  private readonly refused = new Set<string>();
  /** Being looked at, because something in them was not what was written. */
  private readonly doubts = new Set<string>();
  /** Something set aside came to its end without its key: what was written in it is lost. */
  lostForGood = false;
  /** One thing at a time. */
  private line: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: KeeperOptions) {}

  /** A record can be damaged. What is not a name of ours is not one of our folders. */
  private owners(): readonly Owner[] {
    return this.options.owners().map(namely);
  }

  /** There is one: what somebody writes, everywhere in the app. */
  watch(listener: KeeperListener): void {
    this.listener = listener;
  }

  private get stores(): Stores {
    return this.options.stores;
  }

  /**
   * The time, for what belongs to a sign-in, by its own server. For what belongs to none,
   * the phone's clock is wrong only if every server that answered says so: one with a slow
   * clock does not hold up the rest.
   */
  private now(signInId?: string): number {
    const errors = signInId === undefined ? [...this.clocks.values()] : [this.clocks.get(signInId) ?? 0];
    return this.options.now() + (errors.length === 0 ? 0 : Math.max(...errors));
  }

  /** The same, for what somebody else ends by its date. */
  time(): number {
    return this.now();
  }

  /** There is one, too. */
  watchCopies(copies: CopiesListener): void {
    this.copies = copies;
  }

  private inLine<T>(work: () => Promise<T>): Promise<T> {
    const next = this.line.then(work, work);
    this.line = next.catch(() => undefined);
    return next;
  }

  // -------------------------------------------------------------------------
  // starting
  // -------------------------------------------------------------------------

  /** Orders that were not finished. Their sign-ins have to end before {@link start}. */
  orders(): Promise<readonly Order[]> {
    return this.stores.orders();
  }

  /**
   * Puts the folders in order. Only after the records of the sign-ins were read without
   * an error: a folder whose record could not be read looks like nobody's.
   */
  start(): Promise<void> {
    return this.inLine(async () => {
      await attempt(async () => {
        const names = new Set(this.owners().map(({ store }) => store));
        for (const name of await this.stores.stores()) {
          if (!names.has(name)) await attempt(() => this.stores.setAside(name, null, "noRecord"));
        }
      });
      for (const owner of this.owners()) {
        if (owner.ended) await attempt(() => this.eraseOldCopy(owner));
        else await attempt(() => this.ready(owner.id));
      }
      await attempt(() => this.endAsides());
      await attempt(() => this.stores.forgetUnusedKeys());
    });
  }

  /**
   * A store of its own, that opens. The person can take the account off at any moment, and
   * between any two answers of the phone: a store is made only for a sign-in that is there,
   * and if it left meanwhile, nothing stays.
   */
  private async ready(signInId: string): Promise<{ readonly opened: OpenedStore; readonly store: string } | undefined> {
    const owner = this.active(signInId);
    if (owner === undefined) return undefined;
    if (owner.store !== undefined) {
      const opened = await this.stores.open(owner.store);
      if (opened.status === "open") {
        await this.eraseOldCopy(owner);
        return this.has(signInId, owner.store) ? { opened, store: owner.store } : undefined;
      }
      if (opened.status === "erasing") return undefined;
      if (opened.status === "lost") await this.stores.setAside(owner.store, null, "keyLost");
    }
    if (this.active(signInId)?.store !== owner.store) return undefined;
    const store = this.options.random();
    await this.stores.create(store, owner.server, owner.address);
    // If the record cannot be written, the next start finds a store that is nobody's, and empty.
    if (this.active(signInId) !== undefined) await this.options.remember(signInId, { store, validAt: this.now(signInId), ...(owner.store === undefined ? {} : { again: true }) });
    if (!this.has(signInId, store)) {
      await this.stores.setAside(store, null, "noRecord");
      return undefined;
    }
    return { opened: await this.stores.open(store), store };
  }

  private active(signInId: string): Owner | undefined {
    const owner = this.owner(signInId);
    return owner === undefined || owner.ended || this.released.has(signInId) ? undefined : owner;
  }

  // -------------------------------------------------------------------------
  // databases
  // -------------------------------------------------------------------------

  /**
   * `own.db` of an account, open. This is the only place where a database of a store is
   * opened, and it waits for its turn: the library makes the folder of a file that is not
   * there, and one opened after an order would bring back what the order erased.
   *
   * Rejects for a session that ended, or that nobody confirmed for ninety days.
   */
  async open(signInId: string, accountId: string): Promise<OpenAccount> {
    const { account, connections } = await this.heldOf(signInId, accountId, "own");
    return { account, own: connections[0] };
  }

  /**
   * `mail.db`, twice: a list never waits for what is being written. The same rules. It is a
   * copy: when it cannot be used, {@link eraseMail} and it begins from nothing.
   */
  async openMail(signInId: string, accountId: string): Promise<OpenMail> {
    const { account, connections } = await this.heldOf(signInId, accountId, "mail");
    return { account, writer: connections[0], reader: connections[1] ?? connections[0] };
  }

  /** The copy of one account goes, to be downloaded again. What somebody was writing stays, and stays open. */
  eraseMail(signInId: string, accountId: string): Promise<void> {
    return this.inLine(() => this.eraseMailNow(signInId, accountId));
  }

  private async eraseMailNow(signInId: string, accountId: string): Promise<void> {
    await this.shutOne(signInId, accountId, "mail");
    const { store } = this.active(signInId) ?? {};
    if (store === undefined) return;
    await this.stores.eraseCopy(store, accountId);
    // The reserve goes with everything that is not writing.
    if (this.openNow(signInId, accountId) !== undefined) await attempt(() => this.stores.keepReserve(store, accountId));
  }

  /** From inside the line. Whoever has it is told first: nothing that was on its way is of the next one. */
  private async shutOne(signInId: string, accountId: string, kind: Kind): Promise<void> {
    if (kind === "mail") this.copies.erasing?.(signInId, accountId);
    if (!(await this.shutHeld(`${signInId} ${accountId} ${kind}`))) throw new Closed();
  }

  /** From here on nobody gets it. True when it closed, and what is there can be touched. */
  private async shutHeld(key: string): Promise<boolean> {
    const held = this.held.get(key);
    if (held !== undefined) {
      this.held.delete(key);
      const over = Promise.all(held.connections.map((one) => one.close().then(() => true, () => false))).then((all) => all.every(Boolean));
      const closing: Closing = { signInId: held.signInId, accountId: held.account.id, over, isLate: false };
      this.closing.set(key, closing);
      void over.then(() => {
        this.closing.delete(key);
        // Somebody wanted it, and went on without it.
        if (this.refused.delete(key) || closing.isLate) this.copies.available?.(closing.signInId, closing.accountId);
      });
    }
    const closing = this.closing.get(key);
    return closing === undefined || (await this.limited(closing.over)) === true;
  }

  /** Nobody is looking at this account, and the phone asks for memory. It opens again when somebody asks. */
  closeMail(signInId: string, accountId: string): Promise<void> {
    return this.inLine(async () => {
      await this.shutHeld(`${signInId} ${accountId} mail`);
    });
  }

  // -------------------------------------------------------------------------
  // a bad day (docs/specs/L2-mobile-store.md §10)
  // -------------------------------------------------------------------------

  /** The copy is damaged. It goes, and is downloaded again; but not for ever on a memory that is dying (§10.3). */
  refillMail(signInId: string, accountId: string): Promise<void> {
    return this.inLine(() => this.refillNow(signInId, accountId));
  }

  private async refillNow(signInId: string, accountId: string): Promise<void> {
    await this.eraseMailNow(signInId, accountId);
    const { damaged } = this.active(signInId) ?? {};
    await attempt(() => this.options.remember(signInId, { damaged: { ...damaged, [accountId]: [...this.damages(signInId, accountId), this.now(signInId)] } }));
  }

  /** The times of this week. */
  damages(signInId: string, accountId: string): readonly number[] {
    const now = this.now(signInId);
    return (this.active(signInId)?.damaged?.[accountId] ?? []).filter((at) => Math.abs(now - at) < WEEK_MS);
  }

  /** The person asks for the mail to be kept again, although its copy was damaged so many times. */
  async keepAgain(signInId: string, accountId: string): Promise<void> {
    await this.inLine(async () => {
      await this.options.remember(signInId, { damaged: { ...this.active(signInId)?.damaged, [accountId]: [] } });
      await this.shutOne(signInId, accountId, "mail");
    });
  }

  /**
   * What everybody works with. When there is no room, some is made and it is done again, once.
   * When what is read is not what was written, the whole of it is looked at.
   */
  private careful(connection: Connection, signInId: string, accountId: string, kind: Kind): Connection {
    const seen = (error: unknown): never => {
      if (error instanceof StoreError && error.trouble === "damaged") this.doubt(signInId, accountId, kind);
      throw error;
    };
    return {
      all: (sql, params) => connection.all(sql, params).catch(seen),
      batch: async (commands) => {
        try {
          await connection.batch(commands);
        } catch (error) {
          if (!(error instanceof StoreError) || error.trouble !== "full" || !(await this.makeRoom(signInId, accountId, kind))) seen(error);
          await connection.batch(commands).catch(seen);
        }
      },
      interrupt: () => {
        connection.interrupt();
      },
      close: () => connection.close(),
    };
  }

  /** Not in the line: whoever writes may be in it already, saying the last before it is closed. */
  private async makeRoom(signInId: string, accountId: string, kind: Kind): Promise<boolean> {
    const { store } = this.active(signInId) ?? {};
    // The reserve is only for what is nowhere else.
    const [name, id] = kind === "own" && store !== undefined ? [store, accountId] : [null, null];
    return await this.stores.makeRoom(name, id).catch(() => false);
  }

  /** It is damage only when it is seen twice, the second time after closing it and opening it again. */
  private doubt(signInId: string, accountId: string, kind: Kind): void {
    const key = `${signInId} ${accountId} ${kind}`;
    if (this.doubts.has(key) || !this.held.has(key)) return;
    this.doubts.add(key);
    void this.inLine(async () => {
      const owner = this.active(signInId);
      const account = this.held.get(key)?.account;
      const { driver } = this.options;
      if (owner?.store === undefined || account === undefined || driver === undefined) return;
      if (kind === "own") await this.sayClosing(signInId, accountId);
      await this.shutOne(signInId, accountId, kind);
      const isWhole = await looksWhole(driver, account, kind);
      if (isWhole) {
        if (kind === "own") this.copies.reopened?.(signInId, accountId, false);
      } else if (kind === "mail") await this.refillNow(signInId, accountId);
      else await this.setDamagedAside(signInId, owner.store, accountId);
    })
      .catch(() => {
        // Nobody knows, so nothing goes. It was closed all the same, and whoever has it asks for it again.
        if (kind === "own") this.copies.reopened?.(signInId, accountId, false);
      })
      .finally(() => {
        this.doubts.delete(key);
        if (kind === "own") this.listener.settled?.(signInId);
      });
  }

  /** From inside the line, with `own.db` closed. What can be read of it comes back by itself (ownDrafts.ts), and the rest waits there. */
  private async setDamagedAside(signInId: string, store: string, accountId: string): Promise<void> {
    await this.shutOne(signInId, accountId, "mail");
    await this.stores.setAside(store, accountId, "damaged");
    this.copies.reopened?.(signInId, accountId, true);
  }

  /**
   * The `own.db` of an account in use that were damaged. Rejects when nobody can say. They are of the
   * same account of the same sign-in, so they need no answer of its server.
   */
  private async damagedOf(store: string, accountId: string): Promise<readonly Damaged[]> {
    const asides = await this.stores.asides().catch(() => {
      throw new StoreError("unknown");
    });
    return asides.flatMap(({ name, since, reason, store: from }) => (reason === "damaged" && from === store ? [{ name, since, open: () => this.openDamaged(name, accountId) }] : []));
  }

  private async openDamaged(name: string, accountId: string): ReturnType<Damaged["open"]> {
    const { driver } = this.options;
    const opened = await this.stores.openAside(name);
    // Its key may come back.
    if (opened.status === "lost" || driver === undefined) throw new StoreError("unknown");
    const account = opened.status === "open" ? opened.accounts.find(({ id }) => id === accountId) : undefined;
    if (account === undefined) return "other";
    try {
      return await openDatabase(driver, { folder: account.folder, key: account.own, kind: "own" });
    } catch (error) {
      if (error instanceof StoreError && error.trouble === "damaged") return "broken";
      throw error;
    }
  }

  /** Whoever writes says the last of it, and forgets the connection. */
  private async sayClosing(signInId: string, accountId: string): Promise<void> {
    await this.limited((this.listener.closing?.(signInId, accountId) ?? Promise.resolve()).catch(() => undefined));
    this.listener.closed?.(signInId, accountId, false);
  }

  private async heldOf(signInId: string, accountId: string, kind: Kind): Promise<Held> {
    const key = `${signInId} ${accountId} ${kind}`;
    const held = this.held.get(key);
    if (held !== undefined) return held;
    await this.closed(key);
    return this.inLine(async () => {
      try {
        const held = this.held.get(key) ?? (await this.openOne(signInId, accountId, kind));
        this.held.set(key, held);
        // Whoever went on without it did not have to wait for its time.
        if (this.refused.delete(key)) this.copies.available?.(signInId, accountId);
        return held;
      } catch (error) {
        this.refused.add(key);
        throw error;
      }
    });
  }

  /**
   * One that is closing ended. Not in the line, that others need. The first who asks waits as long as
   * anybody does, and until it ends nobody else waits: it may never, and there is a server to ask.
   */
  private async closed(key: string): Promise<void> {
    const closing = this.closing.get(key);
    if (closing === undefined) return;
    if (!closing.isLate && (await this.limited(closing.over)) !== undefined) return;
    closing.isLate = true;
    throw new StoreError("busy");
  }

  private async openOne(signInId: string, accountId: string, kind: Kind, isAgain = false): Promise<Held> {
    const owner = this.active(signInId);
    const { driver } = this.options;
    if (owner?.store === undefined || driver === undefined || this.isLocked(owner)) throw new Closed();
    // It was asked to close while this waited for its turn.
    if (this.closing.has(`${signInId} ${accountId} ${kind}`)) throw new StoreError("busy");
    const { store } = owner;
    if (kind === "mail" && this.damages(signInId, accountId).length > REFILLS) throw new StoreError("failing");
    const opened = await this.stores.open(store);
    const listed = owner.accounts?.find(({ id }) => id === accountId);
    const known = opened.status === "open" ? opened.accounts.find(({ id }) => id === accountId) : undefined;
    // Of another address, since a server was restored: `listed` sets it aside.
    const isOther = known !== undefined && listed !== undefined && !sameText(known.address, listed.address);
    // The person can take the account off between any two answers of the phone.
    if (opened.status !== "open" || isOther || !this.has(signInId, store)) throw new Closed();
    if (known === undefined && listed === undefined) throw new Closed();
    const account = known ?? (await this.stores.account(store, accountId, listed?.address ?? ""));
    if (!this.has(signInId, store)) throw new Closed();
    const one = async (): Promise<Connection> => this.careful(await openDatabase(driver, { folder: account.folder, key: account[kind], kind, small: this.options.small === true }), signInId, accountId, kind);
    let first: Connection;
    try {
      first = await one();
    } catch (error) {
      if (kind !== "own" || !(error instanceof StoreError) || error.trouble !== "damaged") throw error;
      // It was opened twice (db.ts). There is another after this one, unless that is damaged too.
      if (isAgain) throw error;
      await this.setDamagedAside(signInId, store, accountId);
      const held = await this.openOne(signInId, accountId, kind, true);
      this.listener.settled?.(signInId);
      return held;
    }
    if (kind === "own") void this.inLine(() => attempt(() => (this.has(signInId, store) ? this.stores.keepReserve(store, accountId) : Promise.resolve())));
    try {
      if (kind === "own") await rescueActions(first, await this.damagedOf(store, accountId), this.now(signInId), (from) => this.shut([from]));
      const connections: Held["connections"] = kind === "own" ? [first] : [first, await one()];
      if (this.has(signInId, store)) return { signInId, account, connections };
      await this.shut(connections.slice(1));
      throw new Closed();
    } catch (error) {
      await this.shut([first]);
      throw error;
    }
  }

  /**
   * Whether there is something written to open. Opening makes the file, and a store with a
   * file is one that somebody wrote in: without a record it is set aside, and told.
   */
  async isWritten(signInId: string, accountId: string): Promise<boolean> {
    if (this.openNow(signInId, accountId) !== undefined) return true;
    return this.inLine(async () => {
      const { store } = this.active(signInId) ?? {};
      if (store === undefined) return false;
      if (await this.stores.isWritten(store, accountId)) return true;
      // One that was damaged may have left something for the one that is not there yet.
      for (const { name } of await this.damagedOf(store, accountId)) {
        const opened = await this.stores.openAside(name).catch(() => undefined);
        if (opened === undefined || opened.status === "lost" || (opened.status === "open" && opened.accounts.some(({ id }) => id === accountId))) return true;
      }
      return false;
    });
  }

  /** Its session was answered as valid since the app started, and goes on. */
  isValid(signInId: string): boolean {
    return this.valid.has(signInId) && this.active(signInId) !== undefined;
  }

  /** Undefined when it is closed. It does not open it. */
  openNow(signInId: string, accountId: string): Connection | undefined {
    return this.held.get(`${signInId} ${accountId} own`)?.connections[0];
  }

  /** Nobody confirmed the session for too long: the phone may be a lost one. An answer opens it. */
  private isLocked({ id, validAt }: Owner): boolean {
    return validAt !== undefined && !this.valid.has(id) && this.now(id) - validAt >= COPY_DAYS * DAY_MS;
  }

  /** What somebody was writing there waits for its server to answer. */
  locked(signInId: string): boolean {
    const owner = this.active(signInId);
    return owner !== undefined && this.isLocked(owner);
  }

  /**
   * Closes them, from inside the line. `erasing`: there is an order, and nothing in them is
   * worth a wait. False when one did not close.
   */
  private async close(signInId: string, accountId?: string, erasing = false): Promise<boolean> {
    this.copies.leaving?.(signInId, accountId);
    const these = [...this.held].filter(([, one]) => one.signInId === signInId && (accountId === undefined || one.account.id === accountId));
    if (!erasing) {
      await this.limited(Promise.all([...new Set(these.map(([, { account }]) => account.id))].map((id) => (this.listener.closing?.(signInId, id) ?? Promise.resolve()).catch(() => undefined))));
    }
    if (erasing) for (const [, { connections }] of these) for (const one of connections) one.interrupt();
    // Also those that were asked before.
    const before = [...this.closing].flatMap(([key, one]) => (one.signInId === signInId && (accountId === undefined || one.accountId === accountId) ? [key] : []));
    const closed = Promise.all([...these.map(([key]) => key), ...before].map((key) => this.shutHeld(key)));
    this.listener.closed?.(signInId, accountId, erasing);
    return (await closed).every(Boolean);
  }

  private async shut(connections: readonly Connection[]): Promise<boolean> {
    const closed = await this.limited(Promise.all(connections.map((one) => one.close().then(() => true, () => false))));
    return closed?.every(Boolean) ?? false;
  }

  private limited<T>(work: Promise<T>): Promise<T | undefined> {
    return within(work, CLOSE_MS, undefined, this.options.setTimer);
  }

  private has(signInId: string, store: string): boolean {
    return this.active(signInId)?.store === store;
  }

  /** A phone that has not talked to its server for so long may be a lost one, and mail can be downloaded again. */
  private async eraseOldCopy({ id, store, validAt }: Owner): Promise<void> {
    if (store === undefined) return;
    if (validAt === undefined) await this.options.remember(id, { validAt: this.now(id) });
    else if (this.now(id) - validAt >= COPY_DAYS * DAY_MS) await this.stores.eraseCopy(store, null);
  }

  /** Somebody signed in. */
  async entered(signInId: string): Promise<void> {
    await this.inLine(async () => {
      await attempt(() => this.ready(signInId));
    });
    this.listener.settled?.(signInId);
  }

  /**
   * The same person is entering again, and the new sign-in will take the store. Until the
   * records say so nothing opens it. False while something of it is still open.
   */
  release(signInId: string, keepCopy: boolean): Promise<boolean> {
    this.valid.delete(signInId);
    this.released.add(signInId);
    return this.inLine(async () => {
      if (!(await this.close(signInId))) return false;
      const { store } = this.owner(signInId) ?? {};
      if (!keepCopy && store !== undefined) await this.stores.eraseCopy(store, null);
      return true;
    });
  }

  private owner(signInId: string): Owner | undefined {
    return this.owners().find(({ id }) => id === signInId);
  }

  // -------------------------------------------------------------------------
  // while it runs
  // -------------------------------------------------------------------------

  /**
   * A valid session answered, and lists these accounts. One that is not among them is
   * taken for gone the second time: its copy goes, and what was being written waits
   * aside. The same when the id names another mailbox now.
   */
  async listed(signInId: string, accounts: readonly ListedAccount[]): Promise<void> {
    this.valid.add(signInId);
    await this.inLine(() =>
      attempt(async () => {
        const owner = this.owner(signInId);
        if (owner === undefined || owner.ended) return;
        const since = this.now(signInId) - (owner.validAt ?? 0);
        // Written with a clock that was ahead, it would make the ninety days longer.
        if (since >= DAY_MS || since < 0) await this.options.remember(signInId, { validAt: this.now(signInId) });
        const { opened, store } = (await this.ready(signInId)) ?? {};
        if (opened?.status !== "open" || store === undefined) return;

        for (const { id } of opened.accounts) {
          const key = `${signInId} ${id}`;
          if (accounts.some((account) => account.id === id)) {
            this.missing.delete(key);
            continue;
          }
          const since = this.missing.get(key);
          if (since === undefined) {
            this.missing.set(key, this.options.now());
            // Not on the screen from now on, and where it was until this is said twice.
            await this.close(signInId, id);
          }
          else if (this.options.now() - since >= NOT_LISTED_MS) {
            await attempt(() => this.putAside(signInId, store, id, "notListed"));
            this.missing.delete(key);
          }
        }
        for (const { id, address } of accounts) {
          const known = opened.accounts.find((account) => account.id === id);
          if (known !== undefined && !sameText(known.address, address)) await this.putAside(signInId, store, id, "otherAddress");
          await attempt(() => this.stores.account(store, id, address));
        }
      }),
    );
    this.listener.settled?.(signInId);
  }

  /** It did not get to enter: the old sign-in goes on with its store. */
  reclaim(signInId: string): void {
    this.released.delete(signInId);
  }

  /** With nothing of it open: what is written once its folder has another name goes nowhere. */
  private async putAside(signInId: string, store: string, accountId: string, reason: AsideReason): Promise<void> {
    if (!(await this.close(signInId, accountId))) throw new Closed();
    await this.stores.setAside(store, accountId, reason);
  }

  /** The session is over. What was written stays, closed, for when they enter again. */
  ended(signInId: string): Promise<void> {
    this.valid.delete(signInId);
    return this.inLine(async () => {
      await this.close(signInId);
    });
  }

  /**
   * The date of a server's answer. A phone whose clock is ahead would end things too soon.
   * It only ever puts things off: a server with a wrong clock must not end them either.
   */
  heardDate(signInId: string, date: number): void {
    const error = date - this.options.now();
    const before = this.now();
    // What the server of a sign-in that left said stands only until another one speaks.
    for (const id of this.clocks.keys()) if (this.owner(id) === undefined) this.clocks.delete(id);
    this.clocks.set(signInId, error <= -DAY_MS ? error : 0);
    if (Math.abs(this.now() - before) >= DAY_MS) void this.inLine(() => attempt(() => this.endAsides()));
  }

  // -------------------------------------------------------------------------
  // orders
  // -------------------------------------------------------------------------

  /**
   * An order to erase, written down before anything goes. It reaches the store of that
   * sign-in and everything set aside that was of its server and address.
   */
  order(whose: Pick<Owner, "id" | "store" | "server" | "address">, reason: OrderReason): Promise<Erasure> {
    const owner = namely(whose);
    this.valid.delete(owner.id);
    return this.inLine(async () => {
      // One that does not close holds nothing up: an open file can be deleted.
      await this.close(owner.id, undefined, true);
      const own = owner.store === undefined ? [] : [owner.store];
      const others = this.owners().flatMap(({ id, store }) => (id === owner.id || store === undefined ? [] : [store]));
      const look = (): Promise<Targets> => this.stores.targets(owner.store ?? null, owner.server, owner.address, others);
      // Not being able to look for the rest does not save what is known.
      const found = await look().catch(() => undefined);
      const { stores, asides } = found ?? { stores: own, asides: [] };
      const [server, address] = found === undefined ? [owner.server, owner.address] : [null, null];
      const id = await this.stores.order(reason, [...stores], [...asides], server, address).catch(() => undefined);
      return { stores, asides, id, rest: found === undefined ? look : undefined };
    });
  }

  /** True when nothing is left. */
  carryOut({ stores, asides, rest }: Erasure): Promise<boolean> {
    if (![...stores, ...asides].every(isName)) return Promise.resolve(false);
    return this.inLine(async () => {
      const all = await rest?.().catch(() => undefined);
      const { stores: these, asides: those } = all ?? { stores, asides };
      const gone = await this.stores.carryOut([...these], [...those]).catch(() => false);
      return gone && (rest === undefined || all !== undefined);
    });
  }

  /** The record says it too, or is gone. */
  async finish({ id }: Pick<Erasure, "id">): Promise<void> {
    if (id !== undefined) await this.inLine(() => attempt(() => this.stores.finish(id)));
  }

  /** A store that its sign-in leaves without an order. */
  leave(store: string, reason: AsideReason): Promise<void> {
    return this.inLine(() => attempt(() => this.stores.setAside(store, null, reason)));
  }

  // -------------------------------------------------------------------------
  // what was set aside
  // -------------------------------------------------------------------------

  asides(): Promise<readonly Aside[]> {
    return this.inLine(() => this.stores.asides());
  }

  /**
   * Whether it may be listed, copied or moved: only by who has, now, an open session of
   * the same server and the same address. Whoever holds the phone is not always whoever wrote.
   */
  async mayOpen(name: string): Promise<boolean> {
    for (const { id, server, address, ended } of this.owners()) {
      if (ended || !this.valid.has(id)) continue;
      if ((await this.stores.asidesOf(server, address).catch((): string[] => [])).includes(name)) return true;
    }
    return false;
  }

  /** What may be done with it, and for the person it belongs to, whose it was. Nobody else is told a name. */
  async access(name: string): Promise<{ readonly access: Access; readonly address?: string }> {
    for (const { id, server, address, ended } of this.owners()) {
      if (!(await this.stores.asidesOf(server, address).catch((): string[] => [])).includes(name)) continue;
      if (ended) return { access: "signIn" };
      if (!this.valid.has(id)) return { access: "waiting" };
      const opens = await this.withAside(name, ({ accounts }) => Promise.resolve(accounts.length > 0)).catch(() => false);
      return { access: opens ? "open" : "lost", address };
    }
    return { access: "signIn" };
  }

  /**
   * Opens something set aside for as long as `work` takes, in the line: nothing else of the
   * stores moves meanwhile, and `work` must not ask the keeper for anything that waits for
   * its turn. Rejects for whoever may not see it ({@link mayOpen}).
   */
  withAside<T>(name: string, work: (open: OpenAside) => Promise<T>): Promise<T> {
    return this.inLine(async () => {
      const { driver } = this.options;
      if (driver === undefined || !(await this.mayOpen(name))) throw new Closed();
      const aside = (await this.stores.asides()).find((one) => one.name === name);
      const opened = await this.stores.openAside(name);
      if (aside === undefined || opened.status !== "open") throw new Closed();
      const accounts: OpenAccount[] = [];
      try {
        let broken = 0;
        for (const account of opened.accounts) {
          await attempt(async () => {
            try {
              accounts.push({ account, own: await openDatabase(driver, { folder: account.folder, key: account.own, kind: "own" }) });
            } catch (error) {
              if (error instanceof StoreError && error.trouble === "damaged") broken += 1;
            }
          });
        }
        // Its session may have ended while it was being opened.
        if (!(await this.mayOpen(name))) throw new Closed();
        return await work({ aside, accounts, whole: accounts.length === opened.accounts.length, address: opened.accounts[0]?.address ?? opened.address, isBroken: broken > 0 && broken === opened.accounts.length });
      } finally {
        await this.shut(accounts.map(({ own }) => own));
      }
    });
  }

  /** Nothing is left in it of anybody. */
  async emptied(name: string): Promise<boolean> {
    return this.inLine(() => this.end(name, "ended"));
  }

  /**
   * The person it belongs to was told that it is there. Its days count from then. That
   * anybody else holding the phone saw a notice changes nothing.
   */
  told(name: string): Promise<void> {
    return this.inLine(() =>
      attempt(async () => {
        if (!(await this.mayOpen(name))) return;
        const aside = (await this.stores.asides()).find((one) => one.name === name);
        if (aside?.shown === 0) await this.stores.note(name, this.now(), 0, dayOf(this.now()), aside.overdue);
      }),
    );
  }

  /** The person said to erase it. No session is needed for that. */
  async eraseAside(name: string): Promise<boolean> {
    return this.inLine(() => this.end(name, "removed"));
  }

  private async end(name: string, reason: OrderReason): Promise<boolean> {
    const id = await this.stores.order(reason, [], [name], null, null);
    return this.stores.finish(id);
  }

  private async endAsides(): Promise<void> {
    const now = this.now();
    const day = dayOf(now);
    for (const aside of await this.stores.asides()) {
      await attempt(async () => {
        const days = aside.shown > 0 && aside.lastDay !== day ? aside.days + 1 : aside.days;
        const tooLong = now - aside.since >= MOST_DAYS * DAY_MS && !(await this.canHearAbout(aside.name));
        const overdue = tooLong ? aside.overdue || day : 0;
        const isOver =
          (aside.shown > 0 && now - aside.shown >= TOLD_DAYS * DAY_MS && days >= USED_DAYS) ||
          // Twice, on different days: a clock can be wrong, and be put right.
          (tooLong && overdue !== day);
        if (isOver) {
          const isLost = (await this.stores.openAside(aside.name).catch(() => undefined))?.status === "lost";
          if (await this.end(aside.name, "ended")) this.lostForGood ||= isLost;
        }
        else if (days !== aside.days || overdue !== aside.overdue) await this.stores.note(aside.name, aside.shown, days, days === aside.days ? aside.lastDay : day, overdue);
      });
    }
  }

  /** Whether an order about it could still reach this phone. When it cannot be known, it could. */
  private async canHearAbout(name: string): Promise<boolean> {
    for (const { server, address, canHear } of this.owners()) {
      if (canHear && (await this.stores.asidesOf(server, address)).includes(name)) return true;
    }
    return false;
  }
}

/**
 * How a message that was on its way out comes back from having been set aside. After a day
 * nobody expects it to leave by itself any more. `asked`: it is the same session, or its
 * server was asked whether there was an order.
 */
export function comesBackAs(aside: Pick<Aside, "since">, now: number, asked: boolean): "itWas" | "draft" {
  const waited = now - aside.since;
  return asked && waited >= 0 && waited <= DAY_MS ? "itWas" : "draft";
}

/** Reads the whole file. Rejects when nobody knows. */
async function looksWhole(driver: Driver, account: AccountStore, kind: Kind): Promise<boolean> {
  let connection: Connection | undefined;
  try {
    connection = await openDatabase(driver, { folder: account.folder, key: account[kind], kind });
    const rows = await connection.all("PRAGMA quick_check(1)");
    return Object.values(rows[0] ?? {})[0] === "ok";
  } catch (error) {
    if (error instanceof StoreError && error.trouble === "damaged") return false;
    throw error;
  } finally {
    await connection?.close().catch(() => undefined);
  }
}

/** As the folders have them (StoreFolders.kt). */
const isName = (text: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(text);
const namely = <T extends { readonly store?: string | undefined }>(owner: T): T =>
  owner.store === undefined || isName(owner.store) ? owner : { ...owner, store: undefined };

const dayOf = (time: number): number => Math.floor(time / DAY_MS);
const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** What fails here is tried again on the next start, and nothing was decided from it. */
async function attempt(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch {
    // See above.
  }
}
