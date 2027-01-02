import { CAP_PUSH, CAP_VAPID } from "@muu/core/push/subscription";
import type { JmapSession } from "@muu/core/api/jmap";
import { FakeMuu } from "@muu/core/testing/fakeMuu";

import type { Act, NativeNotices, NativeSubscription } from "../push/native";
import { overHttp, SERVER, START } from "./actingPhone";
import { ActingServer } from "./actingServer";

export const RELAY = "https://relay.example.com";
export const APP = "com.example.muu";

/** The native half: it opens nothing, and says what it was asked for. */
export class FakeNative implements NativeNotices {
  blocked: "none" | "play-services" | null = null;
  isAllowedNow = false;
  /** What the person answers to the system. */
  willAllow = true;
  asked = 0;
  name: string | undefined;
  names = 0;
  readonly made = new Map<string, { signIn: string; code: string | null; isRevoked: boolean; accounts: string; isBehind?: boolean; isProved?: boolean }>();
  private count = 0;
  readonly box = new Map<string, Act>();
  readonly said: string[] = [];
  readonly put: string[] = [];
  readonly cleared: string[] = [];
  readonly erased: string[] = [];
  /** Sessions that were said to be over, and are not. */
  readonly goingOn: string[] = [];
  settings: readonly [string, number] | undefined;
  isWaiting: boolean | undefined;
  tapped: ReturnType<NativeNotices["opening"]> = null;
  private readonly listeners = new Map<string, Set<() => void>>();
  /** The Keystore does not answer. */
  isStuck = false;
  /** Or it does, and something is left. */
  leaves = false;

  obstacle = () => this.blocked;
  token = (): Promise<string> => {
    this.name ??= `phone${(this.names += 1)}`;
    return Promise.resolve(this.name);
  };
  /** How many times, and whether it can. */
  forgotten = 0;
  forgets = true;
  forgetToken = (): Promise<null> => {
    this.forgotten += 1;
    if (!this.forgets) return Promise.reject(new Error("offline"));
    this.name = undefined;
    return Promise.resolve(null);
  };
  isAllowed = (): boolean => this.isAllowedNow;
  ask = (): Promise<unknown> => {
    this.asked += 1;
    this.isAllowedNow = this.willAllow;
    return Promise.resolve();
  };
  openSettings = jest.fn();
  subscriptions = (): Promise<readonly NativeSubscription[]> => Promise.resolve([...this.made].map(([id, { signIn, code, isRevoked, isBehind = false }]) => ({ id, signIn, code, isRevoked, isBehind })));
  create = (signIn: string, accounts: string) => {
    const id = `n${(this.count += 1)}`;
    this.made.set(id, { signIn, accounts, code: null, isRevoked: false });
    return Promise.resolve({ id, p256dh: `p-${id}`, auth: `a-${id}` });
  };
  /** The app is closed just before it says it. */
  losesProof = false;
  proved = (id: string): Promise<void> => {
    const one = this.made.get(id);
    if (this.losesProof) return Promise.reject(new Error("closed"));
    if (one !== undefined) [one.code, one.isProved] = [null, true];
    return Promise.resolve();
  };
  /** Those whose address is in the settings of the phone. */
  readonly described = new Set<string>();
  describe = (signIn: string, accounts: string): Promise<void> => {
    this.described.add(signIn);
    for (const one of this.made.values()) if (one.signIn === signIn) one.accounts = accounts;
    return Promise.resolve();
  };
  notRevoked = (signIn: string): Promise<void> => {
    this.goingOn.push(signIn);
    for (const one of this.made.values()) if (one.signIn === signIn) one.isRevoked = false;
    return Promise.resolve();
  };
  erase = (id: string): Promise<boolean> => Promise.resolve(this.made.delete(id) || true);
  clear = (signIn: string): Promise<void> => {
    this.cleared.push(signIn);
    return Promise.resolve();
  };
  eraseSignIn = (signIn: string): Promise<boolean> => {
    if (this.isStuck) return new Promise(() => undefined);
    this.erased.push(signIn);
    if (this.leaves) return Promise.resolve(false);
    this.described.delete(signIn);
    for (const [id, one] of this.made) if (one.signIn === signIn) this.made.delete(id);
    for (const [id, one] of this.box) if (one.signIn === signIn) this.box.delete(id);
    return Promise.resolve(true);
  };
  configure = (removal: string, renewAt: number): void => {
    this.settings = [removal, renewAt];
  };
  /** Nobody used this phone for 90 days. */
  isIdle = false;
  isUnused = (): boolean => this.isIdle;
  used = jest.fn();
  acts = (): Promise<readonly string[]> => Promise.resolve([...this.box.values()].map((one) => JSON.stringify(one)));
  actDone = (id: string): Promise<void> => {
    this.box.delete(id);
    return Promise.resolve();
  };
  say = (act: string, how: string): Promise<void> => {
    this.said.push(`${(JSON.parse(act) as Act).id} ${how}`);
    return Promise.resolve();
  };
  setWaiting = (isWaiting: boolean): void => {
    this.isWaiting = isWaiting;
  };
  opening = (): ReturnType<NativeNotices["opening"]> => {
    const { tapped } = this;
    this.tapped = null;
    return tapped;
  };
  seen = (_signIn: string, account: string, ids: readonly string[]): Promise<void> => {
    this.put.push(`${account} ${ids.join()}`);
    return Promise.resolve();
  };
  /** As on iOS. Undefined on Android. */
  platform?: () => "apns" | "apns-sandbox";
  hush?: (signIn: string) => Promise<void>;
  unread?: (signIn: string, account: string, count: number) => Promise<void>;
  takeWork?: () => Promise<boolean>;
  workDone?: () => Promise<void>;
  remind?: (at: number) => Promise<void>;
  addListener = (event: string, listener: () => void) => {
    const all = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, all.add(listener));
    return { remove: () => all.delete(listener) };
  };
  tell(event: "onToken" | "onVerification" | "onOpening" | "onWork"): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
}

interface Registered {
  readonly platform: string;
  readonly token: string;
  readonly vapidKey: string;
  readonly slot: number;
  readonly app: string;
}

/** The relay, that remembers only what a test looks at. */
export class FakeRelay {
  readonly issuer = RELAY;
  readonly options = { domains: [] as string[] };
  readonly registered = new Map<string, Registered>();
  readonly revoked: string[] = [];
  now = START;
  /** An answer instead of its own. */
  fault: (method: string) => number | undefined = () => undefined;
  private count = 0;

  readonly fetch: typeof fetch = (_input, init) => {
    const method = init?.method ?? "GET";
    const status = this.fault(method);
    if (status === 0) return Promise.reject(new TypeError("offline"));
    if (status !== undefined) return Promise.resolve(new Response(JSON.stringify({ code: "relay.unavailable" }), { status }));
    const body = JSON.parse(init?.body as string) as Registered & { readonly endpoint: string; readonly revokeToken: string };
    if (method === "DELETE") {
      if (body.revokeToken !== `r ${body.endpoint}` || !this.registered.delete(body.endpoint)) return Promise.resolve(new Response(null, { status: 404 }));
      this.revoked.push(body.endpoint);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const endpoint = `${RELAY}/p/v1/k.${(this.count += 1)}`;
    this.registered.set(endpoint, body);
    return Promise.resolve(new Response(JSON.stringify({ endpoint, revokeToken: `r ${endpoint}`, expiresAt: new Date(this.now + 90 * 86_400_000).toISOString() })));
  };
}

export interface Made {
  readonly id: string;
  readonly deviceClientId: string;
  readonly url: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
  readonly code: string;
  state: string;
  maps: Record<string, unknown>;
}

/** What muud does with subscriptions (internal/push/methods.go), next to whatever mail there is. */
export class PushDesk {
  vapidKey = "vapid1";
  hosts: readonly string[] = [new URL(RELAY).host];
  isOff = false;
  readonly made = new Map<string, Made>();
  /** What it sends to prove a phone is there. A test may lose it. */
  prove: (one: Made) => void = () => undefined;
  refusesSet: string | undefined;
  readonly tried: string[] = [];
  private count = 0;

  get capabilities(): JmapSession["capabilities"] {
    return this.isOff ? {} : { [CAP_VAPID]: { applicationServerKey: this.vapidKey }, [CAP_PUSH]: { emailpushDraft: 6, contentPolicy: "summary", pushHosts: this.hosts, maxSubscriptions: 2 } };
  }

  get state(): string {
    return `${this.vapidKey}-${this.hosts.join()}-${this.isOff}`;
  }

  /** Another key: its subscriptions go, and the session says so. */
  rotate(): void {
    this.vapidKey = `vapid${this.count + 2}`;
    this.made.clear();
  }

  answer(name: string, args: Record<string, unknown>): readonly [string, Record<string, unknown>] {
    if (name === "PushSubscription/get") return [name, { list: [...this.made.values()].map(({ id, deviceClientId, state }) => ({ id, deviceClientId, "muu:state": state })), notFound: [] }];
    const { create = {}, update = {}, destroy = [] } = args as { readonly create?: Record<string, Record<string, unknown>>; readonly update?: Record<string, Record<string, unknown>>; readonly destroy?: string[] };
    const out = { created: {} as Record<string, unknown>, notCreated: {} as Record<string, unknown>, updated: {} as Record<string, unknown>, notUpdated: {} as Record<string, unknown>, destroyed: [] as string[], notDestroyed: {} as Record<string, unknown> };
    for (const [key, { deviceClientId, url, keys, types: _types, ...maps }] of Object.entries(create)) {
      this.tried.push("create");
      if (this.refusesSet !== undefined || this.made.size >= 2) {
        out.notCreated[key] = { type: this.refusesSet ?? "overQuota" };
        continue;
      }
      const id = `P${(this.count += 1)}`;
      const one: Made = { id, deviceClientId: deviceClientId as string, url: url as string, keys: keys as Made["keys"], code: `code ${id}`, state: "pending", maps };
      this.made.set(id, one);
      out.created[key] = { id, "muu:state": "pending" };
      this.prove(one);
    }
    for (const [id, { verificationCode, ...maps }] of Object.entries(update)) {
      const one = this.made.get(id);
      if (one === undefined || (verificationCode !== undefined && verificationCode !== one.code)) out.notUpdated[id] = { type: one === undefined ? "notFound" : "invalidProperties" };
      else {
        if (verificationCode !== undefined) one.state = "active";
        else one.maps = { ...one.maps, ...maps };
        out.updated[id] = null;
      }
    }
    for (const id of destroy) if (this.made.delete(id)) out.destroyed.push(id); else out.notDestroyed[id] = { type: "notFound" };
    return [name, out];
  }
}

/** The same server, that sends notices. */
export class PushServer extends ActingServer {
  readonly desk = new PushDesk();

  override async session(): Promise<JmapSession> {
    const session = await super.session();
    return { ...session, capabilities: { ...session.capabilities, ...this.desk.capabilities } };
  }

  protected override get sessionState(): string {
    return `${super.sessionState}-${this.desk.state}`;
  }

  protected override answer(name: string, args: never): readonly [string, Record<string, unknown>] {
    return name.startsWith("PushSubscription/") ? this.desk.answer(name, args) : super.answer(name, args);
  }
}

/** A Muu that sends notices through {@link FakeRelay} to a phone that takes them. */
export function pushWorld(count: number, native = new FakeNative()): { readonly muu: FakeMuu; readonly server: PushServer; readonly desk: PushDesk; readonly relay: FakeRelay; readonly native: FakeNative } {
  const server = new PushServer();
  server.now = () => START;
  const inbox = server.folder("Inbox", "inbox");
  server.folder("Archive", "archive");
  server.folder("Trash", "trash");
  server.folder("Clientes");
  for (let n = 0; n < count; n += 1) server.add(inbox, START / 1000 - n);
  const muu = new FakeMuu({ host: new URL(SERVER).host, domains: ["example.com"], resource: overHttp(server, "ana@example.com") });
  muu.now = START;
  server.desk.prove = ({ deviceClientId, code }) => {
    const one = native.made.get(deviceClientId);
    if (one === undefined) return;
    one.code = code;
    setImmediate(() => { native.tell("onVerification"); });
  };
  return { muu, server, desk: server.desk, relay: new FakeRelay(), native };
}
