import { fetchPrefs } from "@muu/core/mail/prefs";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo, Dimensions } from "react-native";

import ListScreen from "./app/index";
import SettingsScreen from "./app/settings/index";
import type { MailStore } from "./state/mailStore";
import { KeptApp } from "./test/keptApp";
import { openStore, renderWith } from "./test/render";

const mockRouter = { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() };
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({}),
  useFocusEffect: () => undefined,
}));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

let store: MailStore;
beforeEach(() => {
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
});
const press = (name: RegExp): Promise<void> => fireEvent.press(screen.getByRole("button", { name }));

describe("what is set", () => {
  const settings = async (screens = <SettingsScreen />): Promise<void> => {
    store = await openStore();
    await renderWith(store, screens);
  };
  const saved = (): unknown => store.getState().mail[store.getState().active!]?.undoSeconds;

  it("in the account is what the webmail has: for how long a message can be called back", async () => {
    await settings();
    await press(/^Deshacer envío.*10 segundos/);
    await fireEvent.press(screen.getByRole("radio", { name: "30 segundos" }));
    await waitFor(() => { expect(screen.getByRole("button", { name: /^Deshacer envío.*30 segundos/ })).toBeTruthy(); });
    const { ref, key } = store.account(store.getState().active)!;
    const { prefs } = await fetchPrefs(store.client(key)!, ref.accountId);
    expect(prefs.undoSendSeconds).toBe(30);
    // And it is what the next message gets.
    expect(store.reach(ref)?.undoSeconds).toBe(30);
  });

  it("goes back to how it was when the server does not take it, and says so", async () => {
    await settings();
    jest.spyOn(store.client(store.getState().active!)!, "call").mockRejectedValue(new TypeError("offline"));
    await press(/^Deshacer envío/);
    await fireEvent.press(screen.getByRole("radio", { name: "5 segundos" }));
    expect(await screen.findByText("No se pudo guardar el cambio")).toBeTruthy();
    expect(saved()).toBe(10);
  });

  it("in the phone is how it looks, for every account", async () => {
    await settings(<><SettingsScreen /><ListScreen /></>);
    expect(screen.getByText("planta-v3.pdf")).toBeTruthy();
    await press(/^Densidad/);
    await fireEvent.press(screen.getByRole("radio", { name: /^Compacta/ }));
    expect(screen.queryByText("planta-v3.pdf")).toBeNull();
    // What a row says to a screen reader is the same.
    expect(screen.getByRole("button", { name: /Planos de la casa Rivas.*Tiene un adjunto/ })).toBeTruthy();
    await press(/^Tema/);
    await fireEvent.press(screen.getByRole("radio", { name: "Oscuro" }));
    expect(screen.getByRole("button", { name: /^Tema.*Oscuro/ })).toBeTruthy();
  });
});

describe("the mail without a connection", () => {
  let bench: KeptApp;
  afterEach(() => bench.end());
  const says = async (text: RegExp): Promise<void> => {
    await renderWith(bench.store, <SettingsScreen />);
    expect(screen.getByLabelText(text)).toBeTruthy();
  };

  it("is here when the phone keeps it, with its server or without", async () => {
    bench = await new KeptApp(3).withTexts();
    await says(/^Correo sin conexión, Tu correo reciente está en este teléfono/);
    await screen.unmount();
    bench.offline();
    await bench.restart();
    await says(/^Correo sin conexión, Tu correo reciente está en este teléfono/);
  });

  it("is said to be on its way until it is here", async () => {
    bench = await new KeptApp(3).open();
    await says(/^Correo sin conexión, Tu correo reciente se está trayendo/);
  });

  it("is said not to be here when its server cannot, and in the demonstration", async () => {
    bench = new KeptApp(3);
    Object.assign(bench.server, { kind: "old" });
    await bench.open();
    await says(/^Correo sin conexión, El correo de esta cuenta no se guarda/);
    await screen.unmount();
    await renderWith(await openStore(), <SettingsScreen />);
    expect(screen.getByLabelText(/^Correo sin conexión, El correo de esta cuenta no se guarda/)).toBeTruthy();
  });
});
