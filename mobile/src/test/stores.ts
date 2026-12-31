import type { AccountStore, Aside, AsideReason, OpenedStore, Order, OrderReason, Stores, Targets } from "../store/stores";

interface Held {
  readonly key: string;
  readonly server: string;
  readonly address: string;
  accounts: AccountStore[];
  /** What is in the folder of each account, by its id. */
  readonly files: Map<string, Set<string>>;
}

/**
 * The folders, in memory, with everything in sight. The real ones have their own tests
 * (modules/muu-store/jvm-test): this one is for the decisions about them.
 */
export class MemoryStores implements Stores {
  readonly held = new Map<string, Held>();
  readonly aside = new Map<string, Held & { about: Aside }>();
  readonly ordered = new Map<string, Order>();
  /** The server and the address of the orders that could not look for the rest. */
  private readonly rests = new Map<string, readonly [string, string]>();
  readonly keys = new Set<string>();
  /** Calls that fail right now, by name. */
  readonly failing = new Set<keyof Stores>();
  /** Something resists being deleted. */
  stuck = false;
  now: () => number = () => 0;
  /** What is in the folders and is not here goes with them. */
  onMove: (from: string, to: string) => void = () => undefined;
  onDelete: (folder: string) => void = () => undefined;
  onEraseCopy: (folder: string) => void = () => undefined;
  private count = 0;

  /** What somebody was writing, wherever it is: "store/account/file" or "aside:name/account/file". */
  readonly writing = (): string[] =>
    [...[...this.held].map(([name, held]) => [name, held] as const), ...[...this.aside].map(([name, held]) => [`aside:${name}`, held] as const)].flatMap(
      ([name, { files }]) => [...files].flatMap(([id, inside]) => [...inside].filter((file) => file !== "mail.db").map((file) => `${name}/${id}/${file}`)),
    );
  readonly copies = (): string[] => [...this.held].flatMap(([name, { files }]) => [...files].flatMap(([id, inside]) => (inside.has("mail.db") ? [`${name}/${id}`] : [])));

  /** Mail that was downloaded, and something written. */
  plant(store: string, id: string, ...files: string[]): void {
    this.held.get(store)?.files.set(id, new Set(files.length === 0 ? ["mail.db", "own.db"] : files));
  }

  private step(name: keyof Stores): void {
    if (this.failing.has(name)) throw new Error(`${name} failed`);
  }

  private isErasing(name: string): boolean {
    return [...this.ordered.values()].some(({ stores }) => stores.includes(name));
  }

  stores = async (): Promise<string[]> => {
    this.step("stores");
    return Promise.resolve([...this.held.keys()]);
  };

  create = async (name: string, server: string, address: string): Promise<void> => {
    this.step("create");
    if (this.held.has(name)) throw new Error("There is one");
    this.held.set(name, { key: name, server, address, accounts: [], files: new Map() });
    this.keys.add(name);
    return Promise.resolve();
  };

  open = async (name: string): Promise<OpenedStore> => {
    this.step("open");
    const held = this.held.get(name);
    if (this.isErasing(name)) return Promise.resolve({ status: "erasing" });
    if (held === undefined) return Promise.resolve({ status: "absent" });
    if (!this.keys.has(held.key)) return Promise.resolve({ status: "lost" });
    return Promise.resolve({ status: "open", server: held.server, address: held.address, accounts: [...held.accounts] });
  };

  account = async (name: string, id: string, address: string): Promise<AccountStore> => {
    this.step("account");
    const held = this.held.get(name);
    if (held === undefined) throw new Error("There is no store");
    const known = held.accounts.find((account) => account.id === id);
    if (known !== undefined) {
      if (known.address.toLowerCase() !== address.toLowerCase()) throw new Error("It was of another address");
      return known;
    }
    this.count += 1;
    const key = (kind: string): string => `${kind}${this.count}`.padStart(64, "0");
    const made = { id, address, folder: `/phone/mail/${name}/${id}`, mail: key("a"), own: key("b"), files: key("c") };
    held.accounts.push(made);
    return Promise.resolve(made);
  };

  isWritten = async (name: string, id: string): Promise<boolean> => {
    this.step("isWritten");
    return Promise.resolve([...(this.held.get(name)?.files.get(id) ?? [])].some((file) => file !== "mail.db"));
  };

  eraseCopy = async (name: string, id: string | null): Promise<void> => {
    this.step("eraseCopy");
    for (const [account, files] of this.held.get(name)?.files ?? []) if (id === null || id === account) files.delete("mail.db");
    for (const { id: account, folder } of this.held.get(name)?.accounts ?? []) if (id === null || id === account) this.onEraseCopy(folder);
    return Promise.resolve();
  };

  /** Accounts with their reserve, by store and id. */
  readonly reserves = new Set<string>();
  /** Making room does not help. */
  isPacked = false;

  keepReserve = async (name: string, id: string): Promise<void> => {
    this.step("keepReserve");
    if (this.held.get(name)?.accounts.some((account) => account.id === id) === true) this.reserves.add(`${name} ${id}`);
    return Promise.resolve();
  };

  makeRoom = async (name: string | null, id: string | null): Promise<boolean> => {
    this.step("makeRoom");
    if (this.isPacked) return Promise.resolve(false);
    this.onMakeRoom();
    const had = name !== null && this.reserves.delete(`${name} ${id ?? ""}`);
    return Promise.resolve(had || name === null);
  };
  /** The files of messages go. */
  onMakeRoom: () => void = () => undefined;

  openAside = async (name: string): Promise<OpenedStore> => {
    this.step("openAside");
    const held = this.aside.get(name);
    if ([...this.ordered.values()].some(({ asides }) => asides.includes(name))) return Promise.resolve({ status: "erasing" });
    if (held === undefined) return Promise.resolve({ status: "absent" });
    if (!this.keys.has(held.key)) return Promise.resolve({ status: "lost" });
    const accounts = held.accounts.map((account) => ({ ...account, folder: `/phone/mail/.aside/${name}/${account.id}` }));
    return Promise.resolve({ status: "open", server: held.server, address: held.address, accounts });
  };

  /** Whether an account has its folder, by the name that modules/muu-store gives it. */
  readonly isThere = (folder: string): boolean => {
    const [, first = "", second = "", third = ""] = /\/mail\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(folder) ?? [];
    return first === ".aside" ? this.aside.get(second)?.accounts.some(({ id }) => id === third) === true : this.held.get(first)?.accounts.some(({ id }) => id === second) === true;
  };

  setAside = async (name: string, id: string | null, reason: AsideReason): Promise<string | null> => {
    this.step("setAside");
    const held = this.held.get(name);
    if (held === undefined || this.isErasing(name)) return Promise.resolve(null);
    await this.eraseCopy(name, id);
    const taken = new Map([...held.files].filter(([account, files]) => (id === null || id === account) && files.size > 0));
    if (id === null) {
      this.held.delete(name);
      if (taken.size === 0) this.keys.delete(held.key);
    } else {
      held.files.delete(id);
    }
    const accounts = held.accounts.filter((account) => id === null || account.id === id);
    if (id !== null) held.accounts = held.accounts.filter((account) => account.id !== id);
    if (taken.size === 0) return Promise.resolve(null);
    const aside = `aside${(this.count += 1)}`;
    const about = { name: aside, reason, store: held.key, since: this.now(), shown: 0, days: 0, lastDay: 0, overdue: 0 };
    if (id === null) this.onMove(`mail/${name}`, `mail/.aside/${aside}`);
    else this.onMove(`mail/${name}/${id}`, `mail/.aside/${aside}/${id}`);
    this.aside.set(aside, { ...held, accounts, files: taken, about });
    return Promise.resolve(aside);
  };

  asides = async (): Promise<Aside[]> => {
    this.step("asides");
    return Promise.resolve([...this.aside.values()].map(({ about }) => about));
  };

  asidesOf = async (server: string, address: string): Promise<string[]> => {
    this.step("asidesOf");
    return Promise.resolve([...this.aside].filter(([, held]) => held.server === server && held.address.toLowerCase() === address.toLowerCase()).map(([name]) => name));
  };

  note = async (name: string, shown: number, days: number, lastDay: number, overdue: number): Promise<void> => {
    this.step("note");
    const held = this.aside.get(name);
    if (held !== undefined) held.about = { ...held.about, shown, days, lastDay, overdue };
    return Promise.resolve();
  };

  targets = async (store: string | null, server: string, address: string, others: string[]): Promise<Targets> => {
    this.step("targets");
    const same = [...this.held].filter(([name, held]) => name !== store && !others.includes(name) && held.server === server && held.address.toLowerCase() === address.toLowerCase()).map(([name]) => name);
    return { stores: [...(store === null ? [] : [store]), ...same], asides: await this.asidesOf(server, address) };
  };

  order = async (reason: OrderReason, stores: string[], asides: string[], server: string | null, address: string | null): Promise<string> => {
    this.step("order");
    const id = `order${(this.count += 1)}`;
    this.ordered.set(id, { id, reason, stores, asides });
    if (server !== null && address !== null) this.rests.set(id, [server, address]);
    return Promise.resolve(id);
  };

  carryOut = async (stores: string[], asides: string[]): Promise<boolean> => {
    this.step("carryOut");
    for (const name of stores) this.keys.delete(name);
    if (this.stuck) return Promise.resolve(false);
    const keys = asides.map((name) => this.aside.get(name)?.key ?? "");
    for (const name of stores) this.held.delete(name);
    for (const name of asides) this.aside.delete(name);
    for (const key of keys) if (![...this.held.values(), ...this.aside.values()].some((held) => held.key === key)) this.keys.delete(key);
    for (const folder of [...stores, ...asides.map((name) => `.aside/${name}`)]) this.onDelete(`mail/${folder}`);
    return Promise.resolve(true);
  };

  orders = async (): Promise<Order[]> => {
    this.step("orders");
    return Promise.resolve([...this.ordered.values()]);
  };

  finish = async (id: string): Promise<boolean> => {
    this.step("finish");
    const order = this.ordered.get(id);
    if (order === undefined) return true;
    const rest = this.rests.get(id);
    const more = rest === undefined ? [] : await this.asidesOf(...rest).catch(() => undefined);
    if (!(await this.carryOut(order.stores, [...order.asides, ...(more ?? [])])) || more === undefined) return false;
    this.ordered.delete(id);
    return true;
  };

  forgetUnusedKeys = async (): Promise<void> => {
    this.step("forgetUnusedKeys");
    const used = new Set([...this.held.values(), ...this.aside.values()].map(({ key }) => key));
    for (const key of this.keys) if (!used.has(key)) this.keys.delete(key);
    return Promise.resolve();
  };
}
