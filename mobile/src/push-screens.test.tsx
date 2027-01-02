import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { useEffect } from "react";
import { AccessibilityInfo, AppState, type AppStateStatus } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { SignIns } from "./accounts/signIns";
import ListScreen from "./app/index";
import NotificationsScreen from "./app/settings/notifications";
import { plain } from "./compose/richText";
import { MailProvider, useMailStore } from "./mail/MailProvider";
import { phoneMailOf } from "./mail/phoneMail";
import { NoticeTaps } from "./push/NoticeTaps";
import type { NoticesPhone } from "./push/pusher";
import type { MailStore } from "./state/mailStore";
import { MailPhone } from "./test/phone";
import { APP, pushWorld, RELAY } from "./test/push";

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), dismissAll: jest.fn(), canDismiss: jest.fn(() => true) };
jest.mock("expo-router", () => ({ useIsFocused: () => true, useRouter: () => ({ ...mockRouter }), useLocalSearchParams: () => ({}), useFocusEffect: () => undefined }));
jest.mock("expo-linking", () => ({ addEventListener: () => ({ remove: () => undefined }), getLinkingURL: () => null, clearInitialURL: () => undefined }));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true, isInternetReachable: true, type: "WIFI" }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
  getLocales: () => [{ languageTag: "es-AR" }],
  getCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

const ANA = "ana@example.com";
const INVITE = "¿Te avisamos cuando llegue un correo?";

let world: ReturnType<typeof pushWorld>;
let phone: MailPhone & { notices?: NoticesPhone };
let store: MailStore;
let toAppState: ((state: AppStateStatus) => void)[] = [];
const leave: (() => Promise<void>)[] = [];
const eventually = (check: () => void): Promise<void> => waitFor(check, { timeout: 10_000 });

function Reach({ onReady }: { readonly onReady: (store: MailStore) => void }): null {
  const here = useMailStore();
  useEffect(() => {
    onReady(here);
  }, [onReady, here]);
  return null;
}
const reached = (here: MailStore): void => {
  store = here;
};

const App = ({ signIns, children }: { readonly signIns: SignIns; readonly children: React.ReactNode }): React.JSX.Element => (
  <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 412, height: 892 }, insets: { top: 48, right: 0, bottom: 24, left: 0 } }}>
    <GestureHandlerRootView>
      <MailProvider signIns={signIns} files={phone.files}>
        <Reach onReady={reached} />
        <NoticeTaps />
        {children}
      </MailProvider>
    </GestureHandlerRootView>
  </SafeAreaProvider>
);

let shown: SignIns | undefined;
async function open(element: React.JSX.Element): Promise<void> {
  shown = new SignIns(phone);
  const view = await render(<App signIns={shown}>{element}</App>);
  leave.push(async () => {
    await view.unmount();
    store.close();
  });
  await eventually(() => {
    expect(store.getState().list.status).toBe("ready");
  });
}
const active = (): Promise<void> =>
  act(() => {
    for (const listener of toAppState) listener("active");
  });

beforeEach(async () => {
  jest.clearAllMocks();
  toAppState = [];
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  jest.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
    toAppState.push(listener);
    return { remove: () => undefined };
  });
  world = pushWorld(3);
  phone = new MailPhone(world.muu, world.relay as never);
  phone.notices = { native: world.native, relay: RELAY, appId: APP };
  phone.person = (url) => Promise.resolve(world.muu.signInAt(url, ANA));
  const first = new SignIns(phone);
  await first.load();
  const found = await first.discover(ANA, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  await first.signIn(found.server, ANA);
});

afterEach(async () => {
  for (const one of leave.splice(0)) await one();
  phone.sealed.end();
  jest.restoreAllMocks();
});

describe("the question", () => {
  it("comes with the mail on the screen, says what is seen, and a yes is enough", async () => {
    await open(<ListScreen />);
    expect(await screen.findByText(INVITE)).toBeTruthy();
    expect(screen.getByText(/nunca el texto/)).toBeTruthy();
    expect(world.native.asked).toBe(0);
    // Somebody has it in front of them, and that is written down.
    expect(world.native.used).toHaveBeenCalled();
    await fireEvent.press(screen.getByRole("button", { name: "Activar" }));
    await eventually(() => {
      expect([...world.desk.made.values()].map(({ state }) => state)).toEqual(["active"]);
    });
    expect(screen.queryByText(INVITE)).toBeNull();
  });

  it("does not come back after a no", async () => {
    await open(<ListScreen />);
    await screen.findByText(INVITE);
    await fireEvent.press(screen.getByRole("button", { name: "Ahora no" }));
    await eventually(() => {
      expect(screen.queryByText(INVITE)).toBeNull();
    });
    for (const one of leave.splice(0)) await one();
    await open(<ListScreen />);
    await active();
    expect(screen.queryByText(INVITE)).toBeNull();
    expect(world.native.asked).toBe(0);
    expect(world.desk.made.size).toBe(0);
  });

  it.each(["the server sends none", "the app was built without them", "the phone cannot have them"])("is not asked when %s", async (why) => {
    if (why.startsWith("the server")) world.desk.isOff = true;
    if (why.startsWith("the app")) delete phone.notices;
    if (why.startsWith("the phone")) world.native.blocked = "play-services";
    await open(<ListScreen />);
    await active();
    expect(screen.queryByText(INVITE)).toBeNull();
    // And the mail is there, as always.
    expect(store.getState().list.rows).toHaveLength(3);
  });
});

describe("the settings", () => {
  it("turn them on from there, and to the phone's own when the system does not ask any more", async () => {
    world.native.willAllow = false;
    await open(<NotificationsScreen />);
    await fireEvent.press(await screen.findByText("Permitir avisos"));
    await eventually(() => {
      expect(world.native.openSettings).toHaveBeenCalled();
    });
    // The person allows it there, and comes back.
    world.native.isAllowedNow = true;
    await fireEvent.press(screen.getByText("Permitir avisos"));
    expect(await screen.findByText("Correo nuevo")).toBeTruthy();
  });

  it("are all or nothing for an account, and its folders", async () => {
    world.native.isAllowedNow = true;
    await open(<NotificationsScreen />);
    await fireEvent.press(await screen.findByText("Permitir avisos"));
    await eventually(() => {
      expect(world.desk.made.size).toBe(1);
    });
    const { folders } = world.server.data;
    expect((await screen.findByRole("switch", { name: "Recibidos" })).props.value).toBe(true);
    // It never tells of these.
    expect(screen.queryByRole("switch", { name: "Papelera" })).toBeNull();
    await fireEvent(screen.getByRole("switch", { name: "Clientes" }), "valueChange", true);
    await eventually(() => {
      expect(JSON.stringify([...world.desk.made.values()][0]?.maps)).toContain(folders[3]!.id);
    });
    await fireEvent(screen.getByRole("switch", { name: "Correo nuevo" }), "valueChange", false);
    await eventually(() => {
      expect([world.desk.made.size, world.native.made.size, world.relay.registered.size]).toEqual([0, 0, 0]);
    });
    expect(screen.queryByRole("switch", { name: "Recibidos" })).toBeNull();
  });

  it.each([
    ["says until when they arrive on an iPhone, that renews them only with the app in front", true],
    ["says nothing of it where the phone renews them by itself", false],
  ])("%s", async (_name, isIphone) => {
    if (isIphone) phone.notices = { ...phone.notices!, isInFront: () => true };
    world.native.isAllowedNow = true;
    await open(<NotificationsScreen />);
    await fireEvent.press(await screen.findByText("Permitir avisos"));
    await eventually(() => {
      expect([...world.desk.made.values()].map(({ state }) => state)).toEqual(["active"]);
    });
    const day = new Date(world.relay.now + 90 * 86_400_000).toLocaleDateString("es-AR", { day: "numeric", month: "long" });
    if (isIphone) expect(await screen.findByText(`Dejan de llegar el ${day} si nadie abre la app antes. Alcanza con abrirla, y tu iPhone te lo recuerda unos días antes.`)).toBeTruthy();
    else expect(screen.queryByText(/Dejan de llegar/)).toBeNull();
  });

  it("say why there are none", async () => {
    world.native.blocked = "play-services";
    await open(<NotificationsScreen />);
    expect(screen.getByText(/servicios de Google Play/)).toBeTruthy();
  });
});

it("what a session that ended could not take with it goes when the app is opened", async () => {
  await open(<ListScreen />);
  await fireEvent.press(await screen.findByRole("button", { name: "Activar" }));
  await eventually(() => {
    expect([...world.desk.made.values()].map(({ state }) => state)).toEqual(["active"]);
  });
  world.native.leaves = true;
  world.muu.endSessions("password_changed", false);
  await act(() => store.hear(store.getState().active!));
  await eventually(() => {
    expect(world.native.erased).toHaveLength(1);
  });
  for (const one of leave.splice(0)) await one();
  expect(world.native.made.size).toBe(1);
  world.native.leaves = false;
  const signIns = new SignIns(phone);
  const view = await render(<App signIns={signIns}><ListScreen /></App>);
  leave.push(async () => { await view.unmount(); store.close(); });
  await eventually(() => {
    expect(world.native.made.size).toBe(0);
  });
  expect(signIns.getState().signIns[0]?.ended).toMatchObject({ wipe: false });
});

it("the proof that took too long is given back when it comes, and not an hour later", async () => {
  const { prove } = world.desk;
  let late: (() => void) | undefined;
  world.desk.prove = (one) => { late = () => { prove(one); }; };
  // Nobody waits for it: each wait ends at once.
  Object.assign(phone, { setTimer: (work: () => void) => { setImmediate(work); } });
  await open(<ListScreen />);
  await fireEvent.press(await screen.findByRole("button", { name: "Activar" }));
  await eventually(() => {
    expect(late).toBeDefined();
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
  expect([...world.desk.made.values()].map(({ state }) => state)).toEqual(["pending"]);
  await act(() => { late?.(); });
  await eventually(() => {
    expect([...world.desk.made.values()].map(({ state }) => state)).toEqual(["active"]);
  });
});

describe("a tap on a notice", () => {
  const tapped = (email: string | null): void => {
    world.native.tapped = { signIn: store.getState().accounts[0]!.ref.signInId, account: "a1", email };
  };

  it("opens its message, over the list", async () => {
    await open(<ListScreen />);
    const [, row] = store.getState().list.rows;
    tapped(row!.latest.id);
    await act(() => {
      world.native.tell("onOpening");
    });
    await eventually(() => {
      expect(mockRouter.push).toHaveBeenCalledWith({ pathname: "/conversation", params: { account: row!.account, email: row!.latest.id } });
    });
    expect(mockRouter.dismissAll).toHaveBeenCalled();
    // Once.
    await active();
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
  });

  it("opens the app on it when it was closed", async () => {
    await open(<ListScreen />);
    const { signInId } = store.getState().accounts[0]!.ref;
    const { id } = store.getState().list.rows[0]!.latest;
    await eventually(() => {
      expect(world.server.requests.some((names) => names.includes("Email/changes"))).toBe(true);
    });
    for (const one of leave.splice(0)) await one();
    world.native.tapped = { signIn: signInId, account: "a1", email: id };
    phone.online = false;
    await open(<ListScreen />);
    // Without a connection too: it is on the phone.
    await eventually(() => {
      expect(mockRouter.push).toHaveBeenCalledWith({ pathname: "/conversation", params: { account: store.getState().active, email: id } });
    });
  });

  it("is not lost when what is under it changes while its account opens", async () => {
    await open(<ListScreen />);
    const { signInId } = store.getState().accounts[0]!.ref;
    for (const one of leave.splice(0)) await one();
    // Its server takes its time, and the mail is not on this phone.
    let answer: () => void = () => undefined;
    const { fetchImpl } = phone;
    const isAnswered = new Promise<void>((resolve) => { answer = resolve; });
    Object.assign(phone, { fetchImpl: async (...args: Parameters<typeof fetch>) => isAnswered.then(() => fetchImpl(...args)) });
    phone.stores.held.clear();
    world.native.tapped = { signIn: signInId, account: "a1", email: "e1" };
    const signIns = new SignIns(phone);
    const view = await render(<App signIns={signIns}><ListScreen /></App>);
    for (let n = 0; n < 5; n += 1) await view.rerender(<App signIns={signIns}><ListScreen /></App>);
    leave.push(async () => { await view.unmount(); store.close(); });
    expect(mockRouter.push).not.toHaveBeenCalled();
    await act(() => { answer(); });
    await eventually(() => {
      expect(mockRouter.push).toHaveBeenCalledTimes(1);
    });
  });

  it("opens the draft that an answer became, and the message if there is none", async () => {
    await open(<ListScreen />);
    const [row] = store.getState().list.rows;
    const { ref } = store.getState().accounts[0]!;
    const writing = phoneMailOf(shown!).writing;
    const draft = { version: 1, id: "reply1", account: ref, intent: "reply", to: [{ name: null, email: "turnos@example.org" }], cc: [], bcc: [], typed: {}, subject: "Re: x", body: plain("Voy"), files: [], edits: 1, updatedAt: 1, cameBack: "check" } as const;
    await act(async () => { await writing.begin(draft); writing.leave("reply1"); });
    expect(await screen.findByText(/Iría a una dirección distinta de la del remitente/)).toBeTruthy();
    const tap = async (name: string): Promise<void> => {
      world.native.tapped = { signIn: ref.signInId, account: "a1", email: row!.latest.id, draft: name };
      await act(() => { world.native.tell("onOpening"); });
    };
    await tap("reply1");
    await eventually(() => {
      expect(mockRouter.push.mock.calls).toEqual([[{ pathname: "/compose", params: { draft: "reply1" } }]]);
    });
    await tap("gone");
    await eventually(() => {
      expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: "/conversation", params: { account: row!.account, email: row!.latest.id } });
    });
  });

  it("on the line of the account goes to its Inbox", async () => {
    await open(<ListScreen />);
    await act(async () => {
      await store.show({ kind: "starred" } as never);
    });
    tapped(null);
    await act(() => {
      world.native.tell("onOpening");
    });
    await eventually(() => {
      expect(store.getState().view).toEqual({ kind: "inbox" });
    });
    expect(mockRouter.push).not.toHaveBeenCalled();
  });
});
