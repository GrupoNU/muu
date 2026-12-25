import type { AppIdentity } from "@muu/core/signin/authorization";
import { FakeMuu } from "@muu/core/testing/fakeMuu";
import { nodeCrypto, softwareKey } from "@muu/core/testing/softwareKey";

import type { Phone } from "../accounts/signIns";
import { DraftFiles } from "../compose/draftFiles";
import { MemoryWriting } from "../compose/memoryWriting";
import { demoServers } from "../demo/data";
import { DemoServer, type DemoServerData } from "../demo/server";
import type { HeldKey } from "../device/keys";
import { addressOf } from "../net/fetchAdapter";
import { MemoryFiles } from "./files";
import type { MemoryStores } from "./stores";

const APP: AppIdentity = {
  clientName: "Test build",
  softwareId: "test",
  softwareVersion: "1",
  redirectUri: "com.example.muu:/oauth/callback",
  deviceName: "Pixel de Ana",
  devicePlatform: "android",
};

/** A phone in memory, with everything it keeps in sight. */
export class TestPhone implements Phone {
  readonly app = APP;
  readonly crypto = nodeCrypto;
  readonly held = new Map<string, HeldKey>();
  readonly stored = new Map<string, string>();
  /** The person at the page: what the browser comes back with. */
  person: (url: string) => Promise<string | undefined> = () => Promise.resolve(undefined);
  readonly pages: string[] = [];
  readonly files = new MemoryFiles();
  readonly writing = new MemoryWriting();
  /** As the real phone, that has none yet. A test that wants them brings them. */
  stores: MemoryStores | undefined;
  readonly drafts = new DraftFiles(this.writing);
  online = true;
  private readonly servers: readonly FakeMuu[];

  constructor(...servers: FakeMuu[]) {
    this.servers = servers;
  }

  readonly fetchImpl: typeof fetch = (input, init) => {
    const url = addressOf(input);
    // Each company's own website says where its mail is.
    const named = this.servers.find(({ options }) =>
      options.domains.some((domain) => url === `https://${domain}/.well-known/jmap`),
    );
    if (this.online && named !== undefined) {
      const headers = { Location: `${named.issuer}/.well-known/jmap` };
      return Promise.resolve(new Response(null, { status: 302, headers }));
    }
    const server = this.servers.find(({ issuer }) => url.startsWith(`${issuer}/`));
    if (!this.online || server === undefined) return Promise.reject(new TypeError("offline"));
    return server.fetch(input, init);
  };

  readonly keys: Phone["keys"] = {
    create: (name) => {
      const key = { ...softwareKey(), storage: "software" };
      this.held.set(name, key);
      return Promise.resolve(key);
    },
    open: (name) => Promise.resolve(this.held.get(name)),
    erase: (name) => {
      this.held.delete(name);
      return Promise.resolve();
    },
    names: () => Promise.resolve([...this.held.keys()]),
  };

  readonly vault: Phone["vault"] = {
    get: (name) => Promise.resolve(this.stored.get(name)),
    set: (name, value) => {
      this.stored.set(name, value);
      return Promise.resolve();
    },
    erase: (name) => {
      this.stored.delete(name);
      return Promise.resolve();
    },
  };

  readonly openPage: Phone["openPage"] = (url) => {
    this.pages.push(url);
    return this.person(url);
  };

  readonly isOnline = (): Promise<boolean> => Promise.resolve(this.online);
  readonly pauseImpl = (): Promise<void> => Promise.resolve();
}

/** A Muu with one of the demonstration's companies behind a real sign-in. */
export function companyMuu(index: 0 | 1, change: (data: DemoServerData) => DemoServerData = (data) => data): FakeMuu {
  const servers = demoServers(Date.now(), 0) as readonly [DemoServerData, DemoServerData];
  const data = change(servers[index]);
  const mail = new DemoServer(data);
  const host = new URL(data.origin).host;
  return new FakeMuu({ host, domains: [data.username.split("@")[1] ?? ""], resource: mail.fetch });
}
