import { DraftFiles } from "../compose/draftFiles";
import { OwnDrafts } from "../compose/ownDrafts";
import { Keeper, type Owner } from "../store/keeper";
import { Databases, StoreWriting } from "./ownDatabases";
import { MemoryStores } from "./stores";
import { ANA, EVA, type BenchDisk, type BenchFiles, type SendingBench } from "./writing";

/**
 * What the tests of the engine see of the phone, over `own.db`: the same names, with a row
 * where there was a sealed file.
 */
class Rows extends Map<string, string> {
  constructor(private readonly disk: OwnDisk) {
    super();
  }
  private get all(): Map<string, string> {
    const { databases, owners, files } = this.disk;
    const all = new Map(files.held);
    for (const { id, store } of owners) {
      for (const { own } of this.disk.stores.held.get(store ?? "")?.accounts ?? []) {
        for (const row of databases.sql(own, "SELECT id, data FROM draft")) all.set(`${id}/${String(row.id)}.draft`, String(row.data));
        for (const row of databases.sql(own, "SELECT draft, data FROM quote")) all.set(`${id}/${String(row.draft)}.quote`, String(row.data));
      }
    }
    return all;
  }
  override get size(): number {
    return super.size + (this.disk === undefined ? 0 : this.all.size);
  }
  override get = (path: string): string | undefined => this.all.get(path);
  override has = (path: string): boolean => this.all.has(path);
  override keys = (): MapIterator<string> => this.all.keys();
  override entries = (): MapIterator<[string, string]> => this.all.entries();
  override [Symbol.iterator] = (): MapIterator<[string, string]> => this.all.entries();
  override set = (path: string, text: string): this => {
    const [, signIn = "", id = ""] = /^([^/]+)\/([^/]+)\.draft$/.exec(path) ?? [];
    const store = this.disk.owners.find((owner) => owner.id === signIn)?.store;
    const own = this.disk.stores.held.get(store ?? "")?.accounts[0]?.own;
    if (own === undefined) this.disk.files.held.set(path, text);
    else this.disk.databases.sql(own, "INSERT OR REPLACE INTO draft (id, data) VALUES (?, ?)", id, text);
    return this;
  };
}

export class OwnDisk implements BenchDisk {
  readonly stores = new MemoryStores();
  readonly databases = new Databases(this.stores);
  readonly files = new StoreWriting(this.stores);
  readonly held = new Rows(this);
  owners: Owner[] = [ANA, EVA].map(({ signInId, server, accountId }) => {
    const address = signInId === "ana" ? "ana@example.com" : "eva@example.net";
    return { id: signInId, server, address, ended: false, canHear: true, accounts: [{ id: accountId, address }] };
  });
  broken = false;
  private names = 0;
  /** Each draft on its way to the disk, for a test to look at. */
  seal: BenchDisk["seal"] = () => Promise.resolve();
  keeper!: Keeper;

  constructor(private readonly bench: SendingBench) {
    this.databases.before = async (commands) => {
      if (this.broken) throw new Error("no space left");
      for (const [sql, params = []] of commands) {
        if (sql.startsWith("INSERT OR REPLACE INTO draft")) await this.seal(`${String(params[0])}.draft`, String(params[1]));
      }
    };
  }

  async start(signIns: readonly string[]): Promise<BenchFiles> {
    this.owners = this.owners.filter(({ id }) => signIns.includes(id));
    const now = (): number => this.bench.clock.now;
    const keeper = new Keeper({
      stores: this.stores,
      driver: this.databases.driver,
      random: () => `store${(this.names += 1)}`,
      now,
      owners: () => this.owners,
      remember: (id, change) => {
        this.owners = this.owners.map((owner) => (owner.id === id ? { ...owner, ...change } : owner));
        return Promise.resolve();
      },
    });
    this.keeper = keeper;
    await keeper.start();
    const own = new OwnDrafts({
      keeper,
      old: new DraftFiles(this.files),
      now,
      writer: (id) => {
        const owner = this.owners.find((one) => one.id === id);
        return owner === undefined ? undefined : { server: owner.server, store: owner.store, accounts: (owner.accounts ?? []).map((account) => account.id), formerly: [], asDrafts: [], isAgain: false };
      },
      areDrafts: () => Promise.resolve(),
      former: () => undefined,
    });
    const erase = own.erase.bind(own);
    return Object.assign(own, {
      /** As SignIns.end does. */
      erase: async (id: string): Promise<boolean> => {
        const owner = this.owners.find((one) => one.id === id);
        if (owner === undefined) return true;
        const erasure = await keeper.order(owner, "removed");
        this.owners = this.owners.filter((one) => one !== owner);
        const gone = await keeper.carryOut(erasure);
        return (await erase(id)) && gone;
      },
      /** As SignIns.inherit does. */
      adopt: async (from: string, to: string): Promise<void> => {
        await keeper.release(from, true);
        this.owners = this.owners.map((owner) => (owner.id === from ? { ...owner, id: to } : owner));
        await keeper.entered(to);
      },
    });
  }
}
