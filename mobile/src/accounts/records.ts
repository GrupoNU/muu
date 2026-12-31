import type { ClientRegistration, DeviceTokens, PendingSignIn } from "@muu/core/signin/authorization";
import type { MuuServer } from "@muu/core/signin/discovery";

import { readJson, type Vault } from "../device/vault";
import type { Account } from "../state/accounts";
import type { Damages } from "../store/keeper";

/**
 * What the phone keeps of each sign-in, and where:
 *
 *   signins       the ids, in order. Written last when one is added and before
 *                 anything else when one is removed: what is not listed does not
 *                 exist, whatever a crash left behind.
 *   signin.<id>   who and where: enough to draw the account before its server
 *                 answers.
 *   tokens.<id>   what opens it, useless without the key of the same id.
 *   client.<host> the app's registration at that server. Nobody's in particular.
 *   former        sign-ins that were entered again and still have to be asked something.
 *   unclaimed     folders of sealed drafts that no sign-in here is of, and since when.
 *   farewells     sessions left here whose servers do not know it yet.
 *   pending       a sign-in waiting for the browser. On a phone with little
 *                 memory the system closes the app behind the page.
 */

/** Why a session ended. `reason` is the server's code; read it with a default. */
export interface Ended {
  readonly reason: string;
  /** The server told this phone to erase. */
  readonly wipe: boolean;
  /** It was erased, and checked. Only then may the screen say so. */
  readonly erased: boolean;
  /** The server does not know this session any more: no order to erase can come. */
  readonly forgotten?: boolean;
}

export interface SignInRecord {
  readonly id: string;
  readonly server: MuuServer;
  /** The address that signed in. */
  readonly login: string;
  readonly client: ClientRegistration;
  /** The accounts as they were last seen, with their names and colours. */
  readonly accounts: readonly Account[];
  readonly ended?: Ended;
  /** The folder of its mail (store/stores.ts). A sign-in from before there was one gets it on starting. */
  readonly store?: string;
  /** The last time its server answered that the session was valid. */
  readonly validAt?: number;
  /** When the copy of each account was found damaged, this week (store/keeper.ts). */
  readonly damaged?: Damages;
  /** It had another store, that was lost. A sealed draft that goes into this one may be an old state of one that went on there. */
  readonly again?: true;
  /** Earlier sign-ins of the same person whose sealed drafts may still be here (compose/ownDrafts.ts). */
  readonly formerly?: readonly string[];
  /** Accounts whose unsent writing came from a session that could not be asked: it comes back as drafts. */
  readonly asDrafts?: readonly string[];
}

/**
 * A sign-in that was entered again before its server said whether there was an order to
 * erase. Its writing waits aside, and it goes on being asked with its own tokens.
 */
export interface FormerRecord {
  readonly record: SignInRecord;
  readonly verdict?: "answered" | "unknown" | "wipe";
}

/** When a folder of nobody was first seen, and the first day on which it was there for too long. 0: it was not. */
export interface Unclaimed {
  readonly since: number;
  readonly overdue: number;
}

export interface PendingRecord {
  readonly id: string;
  readonly address: string;
  readonly startedAt: number;
  readonly request: PendingSignIn;
}

/** A session this phone left without being able to say so. It opens nothing here: its key is gone. */
export interface Farewell {
  readonly server: MuuServer;
  readonly client: ClientRegistration;
  readonly refreshToken: string;
}

const LIST = "signins";
const FAREWELLS = "farewells";
const FORMER = "former";
const UNCLAIMED = "unclaimed";
const PENDING = "pending";
const record = (id: string): string => `signin.${id}`;
const tokens = (id: string): string => `tokens.${id}`;
const client = (host: string): string => `client.${host}`;

export class Records {
  constructor(private readonly vault: Vault) {}

  async load(): Promise<SignInRecord[]> {
    const ids = await this.ids();
    const all = await Promise.all(ids.map((id) => readJson(this.vault, record(id))));
    return all.filter((item): item is SignInRecord => isObject(item) && typeof item.id === "string");
  }

  private async ids(): Promise<readonly string[]> {
    const ids = await readJson(this.vault, LIST);
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  }

  /** `replacing` keeps the place in the list of a sign-in that is entered again. */
  async add(item: SignInRecord, granted: DeviceTokens, replacing?: string): Promise<void> {
    await this.vault.set(tokens(item.id), JSON.stringify(granted));
    await this.save(item);
    const ids = await this.ids();
    const at = replacing === undefined ? -1 : ids.indexOf(replacing);
    await this.vault.set(LIST, JSON.stringify(at < 0 ? [...ids, item.id] : ids.with(at, item.id)));
  }

  save(item: SignInRecord): Promise<void> {
    return this.vault.set(record(item.id), JSON.stringify(item));
  }

  async tokens(id: string): Promise<DeviceTokens | undefined> {
    const value = await readJson(this.vault, tokens(id));
    return isObject(value) && typeof value.accessToken === "string" ? (value as unknown as DeviceTokens) : undefined;
  }

  /** Resolves only when they can be read back: an old refresh token used later ends the session. */
  async saveTokens(id: string, granted: DeviceTokens): Promise<void> {
    const value = JSON.stringify(granted);
    await this.vault.set(tokens(id), value);
    if ((await this.vault.get(tokens(id))) !== value) throw new Error("the tokens could not be stored");
  }

  async farewells(): Promise<readonly Farewell[]> {
    const value = await readJson(this.vault, FAREWELLS);
    return Array.isArray(value) ? (value as Farewell[]) : [];
  }

  async saveFarewells(items: readonly Farewell[]): Promise<void> {
    if (items.length === 0) await this.vault.erase(FAREWELLS);
    else await this.vault.set(FAREWELLS, JSON.stringify(items));
  }

  async former(): Promise<readonly FormerRecord[]> {
    const value = await readJson(this.vault, FORMER);
    return Array.isArray(value) ? (value as FormerRecord[]).filter(({ record: item }) => isObject(item) && typeof item.id === "string") : [];
  }

  async saveFormer(items: readonly FormerRecord[]): Promise<void> {
    if (items.length === 0) await this.vault.erase(FORMER);
    else await this.vault.set(FORMER, JSON.stringify(items));
  }

  async unclaimed(): Promise<Readonly<Record<string, Unclaimed>>> {
    const value = await readJson(this.vault, UNCLAIMED);
    return isObject(value) ? (value as Record<string, Unclaimed>) : {};
  }

  async saveUnclaimed(folders: Readonly<Record<string, Unclaimed>>): Promise<void> {
    if (Object.keys(folders).length === 0) await this.vault.erase(UNCLAIMED);
    else await this.vault.set(UNCLAIMED, JSON.stringify(folders));
  }

  eraseTokens(id: string): Promise<void> {
    return this.vault.erase(tokens(id));
  }

  async remove(id: string): Promise<void> {
    await this.vault.set(LIST, JSON.stringify((await this.ids()).filter((other) => other !== id)));
    await this.vault.erase(tokens(id));
    await this.vault.erase(record(id));
  }

  /** What is still there of a sign-in: the check after erasing. */
  async remains(id: string): Promise<{ readonly tokens: boolean; readonly record: boolean }> {
    const [held, item] = await Promise.all([this.vault.get(tokens(id)), this.vault.get(record(id))]);
    return { tokens: held !== undefined, record: item !== undefined };
  }

  async client(host: string): Promise<ClientRegistration | undefined> {
    const value = await readJson(this.vault, client(host));
    return isObject(value) && typeof value.clientId === "string"
      ? (value as unknown as ClientRegistration)
      : undefined;
  }

  saveClient(host: string, registration: ClientRegistration): Promise<void> {
    return this.vault.set(client(host), JSON.stringify(registration));
  }

  forgetClient(host: string): Promise<void> {
    return this.vault.erase(client(host));
  }

  async pending(): Promise<PendingRecord | undefined> {
    const value = await readJson(this.vault, PENDING);
    return isObject(value) && isObject(value.request) ? (value as unknown as PendingRecord) : undefined;
  }

  savePending(item: PendingRecord): Promise<void> {
    return this.vault.set(PENDING, JSON.stringify(item));
  }

  erasePending(): Promise<void> {
    return this.vault.erase(PENDING);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
