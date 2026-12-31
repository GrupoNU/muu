import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { useEffect } from "react";
import { AccessibilityInfo, AppState, Text, type AppStateStatus } from "react-native";

import { SignIns } from "./accounts/signIns";
import { CopyBanner } from "./mail/CopyBanner";
import { MailProvider, useDemo, useMailStore, type Demo } from "./mail/MailProvider";
import type { AccountKey } from "./state/accounts";
import type { MailState, MailStore } from "./state/mailStore";
import { ActingServer } from "./test/actingServer";
import { START } from "./test/actingPhone";
import { exactMuu, MailPhone } from "./test/phone";

/**
 * The app as `app/_layout.tsx` puts it together, over a phone that keeps mail: who tells whom.
 * What each part does has tests of its own.
 */

const mockNetwork = { state: { isConnected: true, isInternetReachable: true, type: "WIFI" } as Record<string, unknown>, listeners: new Set<() => void>(), tell: (): void => { for (const listener of mockNetwork.listeners) listener(); } };
jest.mock("expo-linking", () => ({ addEventListener: () => ({ remove: () => undefined }), getLinkingURL: () => null, clearInitialURL: () => undefined }));
jest.mock("expo-localization", () => ({ useLocales: () => [{ languageTag: "es-AR" }], useCalendars: () => [{ uses24hourClock: true }] }));
jest.mock("expo-network", () => ({
  useNetworkState: () => {
    const { useSyncExternalStore } = jest.requireActual<typeof import("react")>("react");
    return useSyncExternalStore((listener) => {
      mockNetwork.listeners.add(listener);
      return () => mockNetwork.listeners.delete(listener);
    }, () => mockNetwork.state);
  },
}));

const ANA = "ana@example.com";

let phone: MailPhone;
let server: ActingServer;
let signIns: SignIns;
let store: MailStore;
let demo: Demo;
const leave: (() => Promise<void>)[] = [];
let toAppState: (state: AppStateStatus) => void = () => undefined;

const state = (): MailState => store.getState();
/** By their bytes: a list that comes from the server does not say them. */
const blobs = (): readonly (string | undefined)[] => state().list.rows.map(({ latest }) => server.data.messages.get(latest.id)?.blob);
const key = (): AccountKey => state().active!;

function Inside({ onReady }: { readonly onReady: (store: MailStore, demo: Demo) => void }) {
  const [there, invented] = [useMailStore(), useDemo()];
  useEffect(() => {
    onReady(there, invented);
  }, [onReady, there, invented]);
  return <Text>here</Text>;
}

const isReady = (there: MailStore, invented: Demo): void => {
  store = there;
  demo = invented;
};

/** The app is opened. */
async function open(): Promise<void> {
  signIns = new SignIns(phone);
  const view = await render(
    <MailProvider signIns={signIns} files={phone.files} drafts={phone.drafts}>
      <Inside onReady={isReady} />
      <CopyBanner account={undefined} />
    </MailProvider>,
  );
  leave.push(async () => {
    await view.unmount();
    store.close();
  });
}

const close = async (): Promise<void> => {
  for (const one of leave.splice(0)) await one();
};

const setNetwork = async (isConnected: boolean): Promise<void> => {
  phone.online = isConnected;
  mockNetwork.state = { isConnected, isInternetReachable: isConnected, type: isConnected ? "WIFI" : "NONE" };
  await act(() => {
    mockNetwork.tell();
  });
};

const eventually = (check: () => void): Promise<void> => waitFor(check, { timeout: 10_000 });

beforeEach(async () => {
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  jest.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
    const before = toAppState;
    toAppState = (next) => {
      before(next);
      listener(next);
    };
    return { remove: () => undefined };
  });
  toAppState = () => undefined;
  mockNetwork.state = { isConnected: true, isInternetReachable: true, type: "WIFI" };
  const made = exactMuu(3);
  ({ server } = made);
  phone = new MailPhone(made.muu);
  phone.person = (url) => Promise.resolve(made.muu.signInAt(url, ANA));
  const first = new SignIns(phone);
  await first.load();
  const found = await first.discover(ANA, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  expect(await first.signIn(found.server, ANA)).toMatchObject({ kind: "done" });
});

afterEach(async () => {
  await close();
  phone.sealed.end();
  jest.restoreAllMocks();
});

/** Open, and everything of its server is on the phone. */
async function filled(): Promise<void> {
  await open();
  await eventually(() => {
    expect(state().list.rows).toHaveLength(3);
  });
  await eventually(() => {
    expect(server.requests.some((names) => names.includes("Email/changes"))).toBe(true);
  });
  await quiet();
}

/** New mail at the server. Its bytes. */
function arrives(): string {
  let blob = "";
  server.change(() => {
    ({ blob } = server.add(server.data.folders[0]?.id ?? "", START / 1000 + 60));
  });
  return blob;
}

/** Nothing is asked for any more. */
async function quiet(): Promise<void> {
  for (let before = -1; before !== server.requests.length + server.sessions; ) {
    before = server.requests.length + server.sessions;
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
  }
}

it("opens without a network on the mail that it kept", async () => {
  await filled();
  const seen = blobs();
  await close();
  phone.online = false;
  mockNetwork.state = { isConnected: false, isInternetReachable: false, type: "NONE" };
  await open();
  await eventually(() => {
    expect(blobs()).toEqual(seen);
  });
});

it("reads the list again when the rounds heard something", async () => {
  await filled();
  const blob = arrives();
  await act(() => store.hear(key()));
  await eventually(() => {
    expect(blobs()[0]).toBe(blob);
  });
});

it("says what waits without a network, and sends it once when there is one", async () => {
  await filled();
  const [first] = blobs();
  await setNetwork(false);
  await act(() => store.act("archive", state().list.rows.slice(0, 1)));
  await eventually(() => {
    expect(state().waiting[key()]?.waiting).toBe(1);
  });
  expect(blobs()).not.toContain(first);
  expect(server.did).toEqual([]);
  await setNetwork(true);
  await eventually(() => {
    expect(server.did).toEqual([{ blob: first, what: "Inbox to Archive" }]);
  });
  await quiet();
  expect(server.did).toHaveLength(1);
  expect(state().waiting[key()]?.waiting).toBe(0);
});

it("says what its server refused", async () => {
  await filled();
  server.refuses = () => ({ type: "forbidden" });
  await act(() => store.act("archive", state().list.rows.slice(0, 1)));
  await eventually(() => {
    expect(state().failure).toMatchObject({ kind: "refused", refused: 1 });
  });
  await eventually(() => {
    expect(blobs()).toHaveLength(3);
  });
});

it("brings what waited for a network that costs nothing", async () => {
  let isMetered = true;
  Object.assign(phone, { keeping: { ...phone.keeping, isMetered: () => isMetered } });
  server.change(() => server.add(server.data.folders[0]?.id ?? "", START / 1000 - 10 * 86_400));
  await open();
  await eventually(() => {
    expect(server.reads).toBeGreaterThan(0);
  });
  await quiet();
  const before = server.reads;
  isMetered = false;
  mockNetwork.state = { isConnected: true, isInternetReachable: true, type: "ETHERNET" };
  await act(() => {
    mockNetwork.tell();
  });
  await eventually(() => {
    expect(server.reads).toBe(before + 1);
  });
});

it("closes what nobody looks at when the phone asks for memory", async () => {
  let short = (): void => undefined;
  let isHeard = false;
  Object.assign(phone, { keeping: { ...phone.keeping, onMemory: (listener: () => void) => { [short, isHeard] = [listener, true]; return () => { isHeard = false; }; } } });
  await filled();
  const { open: before } = phone.databases;
  short();
  await quiet();
  expect(phone.databases.open).toBe(before);
  const letGo = jest.spyOn(store, "shownAccounts").mockReturnValue(new Set());
  short();
  await eventually(() => {
    expect(phone.databases.open).toBe(before - 2);
  });
  letGo.mockRestore();
  await close();
  expect(isHeard).toBe(false);
});

it("says what is wrong with the copy, and tries again when the person asks", async () => {
  await filled();
  const { id, accounts } = signIns.getState().signIns[0]!;
  const accountId = accounts[0]?.ref.accountId ?? "";
  await act(async () => {
    for (let n = 0; n < 3; n += 1) await signIns.keeper?.refillMail(id, accountId);
  });
  await act(() => store.hear(key()));
  await eventually(() => {
    expect(state().copies[key()]).toBe("failing");
  });
  await fireEvent.press(await screen.findByRole("button", { name: /La memoria de este teléfono parece estar fallando/ }));
  await eventually(() => {
    expect(state().copies[key()]).toBeUndefined();
  });
  // Of this week, and on the phone: the next start knows it too.
  await close();
  expect(JSON.parse(phone.stored.get(`signin.${id}`) ?? "{}")).toMatchObject({ damaged: { [accountId]: [] } });
});

it("asks for nothing behind, and for what it missed when it is back", async () => {
  await filled();
  await act(() => {
    toAppState("background");
  });
  const blob = arrives();
  await quiet();
  const before = server.requests.length;
  await act(() => store.hear(key()));
  await quiet();
  expect(server.requests.length).toBe(before);
  await act(() => {
    toAppState("active");
  });
  await eventually(() => {
    expect(blobs()[0]).toBe(blob);
  });
});

it.each(["removed", "wiped"] as const)("of an account that is %s, nothing is left nor open", async (how) => {
  await filled();
  const id = signIns.getState().signIns[0]?.id ?? "";
  expect(phone.stores.held.size).toBe(1);
  expect(phone.databases.open).toBeGreaterThan(0);
  await act(async () => {
    if (how === "removed") await signIns.remove(id);
    else await signIns.end(id, { reason: "user_revoked", wipe: true });
  });
  expect([phone.stores.held.size, phone.stores.aside.size, phone.stores.keys.size, phone.stores.ordered.size, phone.databases.open]).toEqual([0, 0, 0, 0, 0]);
  expect(phone.databases.strays).toEqual([]);
  const asked = server.requests.length;
  await quiet();
  expect(server.requests.length).toBe(asked);
  expect(blobs()).toEqual([]);
});

it("the demonstration keeps nothing, and leaves what was there", async () => {
  await filled();
  const seen = blobs();
  await act(() => {
    demo.enter();
  });
  await eventually(() => {
    expect(state().list.rows.length).toBeGreaterThan(3);
  });
  expect(phone.databases.strays).toEqual([]);
  expect(phone.stores.held.size).toBe(1);
  await act(() => {
    demo.leave();
  });
  await eventually(() => {
    expect(blobs()).toEqual(seen);
  });
});

describe("a phone whose stores cannot be used", () => {
  /** With a connection it is the app of before: it shows the mail, archives, and takes it back. */
  async function works(): Promise<void> {
    await open();
    await eventually(() => {
      expect(state().list.rows).toHaveLength(3);
    });
    const [first] = blobs();
    await act(() => store.act("archive", state().list.rows.slice(0, 1)));
    await eventually(() => {
      expect(server.did).toEqual([{ blob: first, what: "Inbox to Archive" }]);
    });
    expect(blobs()).not.toContain(first);
    expect(state().failure).toBeUndefined();
    await act(() => store.undo());
    await eventually(() => {
      expect(server.did.at(-1)).toEqual({ blob: first, what: "Archive to Inbox" });
    });
    await eventually(() => {
      expect(blobs()[0]).toBe(first);
    });
    const blob = arrives();
    await act(() => store.hear(key()));
    await eventually(() => {
      expect(blobs()[0]).toBe(blob);
    });
  }

  it("because their key does not open", async () => {
    phone.stores.failing.add("open");
    phone.stores.failing.add("create");
    await works();
  });

  it("because the Keystore never answers", async () => {
    phone.stores.open = () => new Promise(() => undefined);
    await works();
  });

  it("because no database opens", async () => {
    Object.assign(phone, { driver: () => Promise.reject(Object.assign(new Error("?"), { code: 14 })) });
    await works();
  });

  it("because the disk is full", async () => {
    phone.databases.before = () => Promise.reject(Object.assign(new Error("full"), { code: 13 }));
    await works();
  });
});
