import type { Aside, AsideReason, OpenedStore, Order, OrderReason, Stores, Targets } from "./stores";

const DAY_MS = 24 * 60 * 60_000;
/** Before this, an account that is not listed may be a hiccup of its server. */
const NOT_LISTED_MS = 60_000;
/** Without an answer to a valid session, the downloaded copy goes. */
export const COPY_DAYS = 90;
/** What was set aside: after telling somebody, and at the most. */
const TOLD_DAYS = 30;
const USED_DAYS = 3;
const MOST_DAYS = 90;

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
  /** An order to erase could still come: its server knows the session, and is asked. */
  readonly canHear: boolean;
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
  readonly random: () => string;
  readonly now: () => number;
  /** The sign-ins there are now. */
  readonly owners: () => readonly Owner[];
  /** Resolves when the record of the sign-in says so. */
  readonly remember: (signInId: string, change: { readonly store?: string; readonly validAt?: number }) => Promise<void>;
}

/** What may be done with something set aside by whoever is holding the phone. */
export type Access = "open" | "signIn" | "lost";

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
  /** One thing at a time. */
  private line: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: KeeperOptions) {}

  /** A record can be damaged. What is not a name of ours is not one of our folders. */
  private owners(): readonly Owner[] {
    return this.options.owners().map(namely);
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
    if (this.active(signInId) !== undefined) await this.options.remember(signInId, { store, validAt: this.now(signInId) });
    if (!this.has(signInId, store)) {
      await this.stores.setAside(store, null, "noRecord");
      return undefined;
    }
    return { opened: await this.stores.open(store), store };
  }

  private active(signInId: string): Owner | undefined {
    const owner = this.owner(signInId);
    return owner === undefined || owner.ended ? undefined : owner;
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
  entered(signInId: string): Promise<void> {
    return this.inLine(async () => {
      await attempt(() => this.ready(signInId));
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
  listed(signInId: string, accounts: readonly { readonly id: string; readonly address: string }[]): Promise<void> {
    this.valid.add(signInId);
    return this.inLine(() =>
      attempt(async () => {
        const owner = this.owner(signInId);
        if (owner === undefined || owner.ended) return;
        if (this.now(signInId) - (owner.validAt ?? 0) >= DAY_MS) await this.options.remember(signInId, { validAt: this.now(signInId) });
        const { opened, store } = (await this.ready(signInId)) ?? {};
        if (opened?.status !== "open" || store === undefined) return;

        for (const { id } of opened.accounts) {
          const key = `${signInId} ${id}`;
          if (accounts.some((account) => account.id === id)) {
            this.missing.delete(key);
            continue;
          }
          const since = this.missing.get(key);
          if (since === undefined) this.missing.set(key, this.options.now());
          else if (this.options.now() - since >= NOT_LISTED_MS) {
            await attempt(() => this.stores.setAside(store, id, "notListed"));
            this.missing.delete(key);
          }
        }
        for (const { id, address } of accounts) {
          if (!this.has(signInId, store)) return;
          const known = opened.accounts.find((account) => account.id === id);
          if (known !== undefined && !sameText(known.address, address)) await this.stores.setAside(store, id, "otherAddress");
          await attempt(() => this.stores.account(store, id, address));
        }
      }),
    );
  }

  /** The session is over, or is not known to be good any more. */
  ended(signInId: string): void {
    this.valid.delete(signInId);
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

  /** Somebody was told that it is there. */
  told(name: string): Promise<void> {
    return this.inLine(() =>
      attempt(async () => {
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
        if (isOver) await this.end(aside.name, "ended");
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
