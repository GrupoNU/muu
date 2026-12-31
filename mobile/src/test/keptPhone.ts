import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AccountKey } from "../state/accounts";
import { KeptMails, type KeptMailsOptions } from "../state/keptMail";
import { Keeper, type Owner } from "../store/keeper";
import { POLICY_WAIT_MS, type MailSync } from "../store/sync";
import { Databases } from "./ownDatabases";
import { DiskSealed } from "./sealed";
import { MemoryStores } from "./stores";

export const SERVER = "https://mail.example.com";

/** Sealed files in the folders of {@link MemoryStores}: they are there while the account is. */
export class StoreSealed extends DiskSealed {
  private readonly root = mkdtempSync(join(tmpdir(), "muu-sealed-"));

  constructor(private readonly isThere: (folder: string) => boolean) {
    super();
  }

  protected override place(folder: string): string {
    const place = join(this.root, folder.replace(/[^A-Za-z0-9]/g, "_"));
    if (this.isThere(folder)) mkdirSync(place, { recursive: true });
    else rmSync(place, { recursive: true, force: true });
    return place;
  }

  erase(folder: string): void {
    rmSync(join(this.place(folder), "files"), { recursive: true, force: true });
  }

  end(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

/** The app's keeper, its stores, its databases, its files and the mail that it keeps. Only the disk under them is another one. */
export class KeptPhone {
  readonly stores = new MemoryStores();
  readonly databases = new Databases(this.stores);
  readonly sealed = new StoreSealed(this.stores.isThere);
  owners: Owner[];
  readonly keeper: Keeper;
  readonly mails: KeptMails;
  private names = 0;

  constructor(
    signIns: readonly string[],
    now: () => number,
    options: Partial<KeptMailsOptions> = {},
  ) {
    this.owners = signIns.map((id) => this.ownerOf(id));
    this.stores.onEraseCopy = (folder) => {
      this.sealed.erase(folder);
      const account = [...this.stores.held.values()].flatMap(({ accounts }) => accounts).find((one) => one.folder === folder);
      if (account !== undefined) this.databases.forgetMail(account.mail);
    };
    this.keeper = new Keeper({
      stores: this.stores,
      driver: this.databases.driver,
      random: () => this.name("store"),
      now,
      owners: () => this.owners,
      remember: (id, change) => {
        this.owners = this.owners.map((one) => (one.id === id ? { ...one, ...change } : one));
        return Promise.resolve();
      },
    });
    // What rests goes on when the test says. Who waits for an answer that nobody asks for does end.
    const timer = (work: () => void, ms: number): unknown => (ms === POLICY_WAIT_MS ? setTimeout(work, 1) : undefined);
    this.mails = new KeptMails({ keeper: this.keeper, now, timer, sealed: { files: this.sealed, random: () => this.name("file") }, ...options });
  }

  private name = (kind: string): string => `${kind}${(this.names += 1)}`;

  private ownerOf(id: string): Owner {
    const address = `${id}@example.com`;
    return { id, server: SERVER, address, ended: false, canHear: true, accounts: [{ id: "a1", address }] };
  }

  async start(): Promise<this> {
    await this.keeper.start();
    for (const { id, address } of this.owners) await this.keeper.listed(id, [{ id: "a1", address }]);
    this.mails.setFront(true);
    return this;
  }

  /** The server orders to erase what is of this sign-in, and it leaves. */
  async wipe(id: string): Promise<void> {
    const owner = this.owners.find((one) => one.id === id);
    if (owner === undefined) return;
    const erasure = await this.keeper.order(owner, "wipe");
    this.owners = this.owners.filter((one) => one.id !== id);
    await this.keeper.carryOut(erasure);
    await this.keeper.finish(erasure);
  }

  /** The person enters again, with nothing on the phone. */
  async enter(id: string): Promise<void> {
    this.owners = [...this.owners, this.ownerOf(id)];
    await this.keeper.entered(id);
    await this.keeper.listed(id, [{ id: "a1", address: `${id}@example.com` }]);
  }

  /** The rounds of an account, to wait for them. */
  sync(key: AccountKey): MailSync | undefined {
    return (this.mails as unknown as { readonly all: ReadonlyMap<AccountKey, { readonly sync: MailSync }> }).all.get(key)?.sync;
  }

  /** What was done here and its server, or the copy, does not have. */
  undone(key: AccountKey): number {
    return (this.mails as unknown as { readonly all: ReadonlyMap<AccountKey, { readonly wishes: { readonly actions: readonly unknown[] } }> }).all.get(key)?.wishes.actions.length ?? 0;
  }

  /** Until there is nothing on its way, whoever asked for it. */
  async still(key: AccountKey): Promise<void> {
    const until = Date.now() + 20_000;
    for (let calm = 0; calm < 8; ) {
      await new Promise((resolve) => setImmediate(resolve));
      calm = (this.sync(key) as unknown as { readonly running?: boolean } | undefined)?.running === true ? 0 : calm + 1;
      if (Date.now() > until) throw new Error(`It does not end: ${JSON.stringify(this.mails.status(key))}`);
    }
  }

  async end(): Promise<void> {
    this.mails.close();
    for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
    this.sealed.end();
  }
}
