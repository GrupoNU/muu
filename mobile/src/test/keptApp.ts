import type { Account } from "../state/accounts";
import { MailStore, type Connection } from "../state/mailStore";
import type { MailSource } from "../state/source";
import type { MailRows } from "../store/mail";
import type { MailSync } from "../store/sync";
import { ActingPhone, keyOf, overHttp, refOf, SERVER, START } from "./actingPhone";
import { ActingServer } from "./actingServer";
import { DiskSealed } from "./sealed";

export const KEY = keyOf("ana");
const ANA = "ana@example.com";
const account: Account = { key: KEY, ref: refOf("ana"), name: "Aurora", address: ANA, ownAddresses: [ANA], isPersonal: true, readOnly: false, brand: { primary: "#000000", onPrimary: "#ffffff" } };

const notOpen = (): never => {
  throw new Error("It is not open");
};

/** The store behind the screens, over a phone that keeps its mail, as MailProvider will put them together. */
export class KeptApp {
  readonly server = new ActingServer();
  readonly phone = new ActingPhone(["ana"]);
  store!: MailStore;

  constructor(count: number) {
    const { server } = this;
    server.now = () => this.phone.now;
    const inbox = server.folder("Inbox", "inbox");
    server.folder("Archive", "archive");
    server.folder("Trash", "trash");
    server.folder("Drafts", "drafts");
    server.folder("Sent", "sent");
    for (let n = 0; n < count; n += 1) server.add(inbox, START / 1000 - n);
  }

  get connection(): Connection {
    return { signIn: { id: "ana", server: SERVER, status: "active" }, fetchImpl: overHttp(this.server, ANA), known: [account] } as unknown as Connection;
  }

  async open(): Promise<this> {
    await this.phone.start();
    this.store = new MailStore(() => Promise.resolve(), this.phone.mails);
    const { store } = this;
    this.phone.told = { onHeard: (key) => void store.reread(key), onReport: (key, report) => void store.report(key, report), onWaiting: (key) => { store.waitingChanged(key); } };
    await store.start([this.connection]);
    return this;
  }

  async restart(): Promise<void> {
    this.store.close();
    await this.phone.close();
    await this.open();
  }

  /** What the list asks, and what is under it. */
  get source(): MailSource {
    return (this.store as unknown as { readonly runtimes: ReadonlyMap<string, { readonly source: MailSource }> }).runtimes.get(KEY)?.source ?? notOpen();
  }

  get sync(): MailSync {
    return (this.phone.mails as unknown as { readonly all: ReadonlyMap<string, { readonly sync: MailSync }> }).all.get(KEY)?.sync ?? notOpen();
  }

  /** Once it is open. */
  get copy(): MailRows {
    return (this.sync as unknown as { readonly rows: MailRows }).rows;
  }

  offline(): void {
    this.server.fault = () => "before";
  }

  async online(): Promise<void> {
    this.server.fault = () => undefined;
    this.phone.mails.networkChanged();
    await this.store.reopen();
  }

  /** Open, with everything that its server has, the text of the messages included. */
  async withTexts(): Promise<this> {
    let names = 0;
    this.phone.extra = { sealed: { files: new DiskSealed(), random: () => `file${(names += 1)}` } };
    await this.open();
    await this.phone.equal("ana");
    for (let reads = -1; reads !== this.server.reads; ) {
      ({ reads } = this.server);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return this;
  }

  async end(): Promise<void> {
    this.store.close();
    await this.phone.close();
  }

  get rows(): readonly (string | undefined)[] {
    return this.store.getState().list.rows.map(({ latest }) => latest.id);
  }

  folder(name: string): string {
    return this.server.data.folders.find((folder) => folder.name === name)?.id ?? "";
  }
}
