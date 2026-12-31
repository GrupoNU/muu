import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactElement } from "react";
import { AccessibilityInfo, Dimensions } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { SignIns } from "./accounts/signIns";
import ApartScreen from "./app/settings/apart";
import FirstScreen from "./app/index";
import { newMessage } from "./compose/quote";
import { MailProvider } from "./mail/MailProvider";
import { MailStore } from "./state/mailStore";
import { MemoryFiles } from "./test/files";
import { companyMuu, KeepingPhone } from "./test/phone";

const mockRouter = { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() };
jest.mock("expo-router", () => ({ useIsFocused: () => true, useRouter: () => mockRouter, useLocalSearchParams: () => ({}), useFocusEffect: () => undefined }));
jest.mock("expo-linking", () => ({ addEventListener: () => ({ remove: () => undefined }), getLinkingURL: () => null, clearInitialURL: () => undefined }));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({ useLocales: () => [{ languageTag: "es-AR" }], useCalendars: () => [{ uses24hourClock: true }] }));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

const ANA = "ana@aurora.example.com";
const calm = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

let phone: KeepingPhone;
let signIns: SignIns;
let store: MailStore;

afterEach(() => {
  store.close();
});

/** Ana signed in, and wrote something in a mailbox whose id is of another one now. */
beforeEach(async () => {
  jest.clearAllMocks();
  store = new MailStore();
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  const muu = companyMuu(0);
  phone = new KeepingPhone(muu);
  phone.person = (url) => Promise.resolve(muu.signInAt(url, ANA));
  signIns = new SignIns(phone);
  await signIns.load();
  const found = await signIns.discover(ANA, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  const outcome = await signIns.signIn(found.server, ANA);
  const id = outcome.kind === "done" ? outcome.id : "";
  await signIns.keeper?.listed(id, [{ id: "old", address: "ventas@aurora.example.com" }]);
  const account = { server: found.server.issuer, signInId: id, accountId: "old" };
  const { draft } = newMessage({ account, id: "d1", now: Date.now(), newId: () => "x", identities: [], ownAddresses: [], signature: undefined });
  await signIns.drafts?.save({ ...draft, subject: "Presupuesto de la obra", edits: 1, body: { text: "Hola, te paso los números.", spans: [] } });
  await signIns.keeper?.listed(id, [{ id: "old", address: "otra@aurora.example.com" }]);
  expect(phone.stores.aside.size).toBe(1);
  signIns = new SignIns(phone);
});

const show = (element: ReactElement) =>
  render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 412, height: 892 }, insets: { top: 48, right: 0, bottom: 24, left: 0 } }}>
      <GestureHandlerRootView>
        <MailProvider files={new MemoryFiles()} signIns={signIns} store={store}>
          {element}
        </MailProvider>
      </GestureHandlerRootView>
    </SafeAreaProvider>,
  );

it("says on the first screen that something was kept apart, and its days begin to count", async () => {
  await show(<FirstScreen />);
  await fireEvent.press(await waitFor(() => screen.getByRole("button", { name: /Algunos correos que estabas escribiendo quedaron aparte/ }), { timeout: 5000 }));
  expect(mockRouter.push).toHaveBeenCalledWith("/settings/apart");
  await waitFor(() => { expect([...phone.stores.aside.values()][0]?.about.shown).toBeGreaterThan(0); });
});

it("without a session of that mailbox it says that there is something, and shows nothing of it", async () => {
  phone.online = false;
  await show(<ApartScreen />);
  await waitFor(() => screen.getByText("Vas a poder verlo cuando responda su servidor."), { timeout: 5000 });
  expect(screen.queryByText(/Presupuesto|números/)).toBeNull();
  await fireEvent.press(screen.getByRole("button", { name: "Borrar todo" }));
  await fireEvent.press(screen.getByRole("button", { name: "Borrarlo" }));
  await waitFor(() => { expect(phone.stores.aside.size).toBe(0); });
});

it("with it, lists what there is and takes it to an account to go on writing", async () => {
  await show(<ApartScreen />);
  await waitFor(() => screen.getByText("Presupuesto de la obra"), { timeout: 5000 });
  screen.getByText("Hola, te paso los números.");
  await fireEvent.press(screen.getByRole("button", { name: "Seguir escribiéndolo" }));
  await waitFor(() => { expect(mockRouter.push).toHaveBeenCalledWith({ pathname: "/compose", params: { draft: "d1" } }); });
  await waitFor(() => screen.getByText("No hay nada guardado aparte."));
  await act(calm);
});

it.each([
  ["the session ends", false],
  ["an order comes", true],
])("shows nothing of it any more when %s", async (_when, wipe) => {
  await show(<ApartScreen />);
  await waitFor(() => screen.getByText("Presupuesto de la obra"), { timeout: 5000 });
  const { id } = signIns.getState().signIns[0]!;
  await act(async () => {
    await signIns.end(id, { reason: wipe ? "user_revoked" : "password_changed", wipe });
  });
  expect(screen.queryByText(/Presupuesto|números/)).toBeNull();
  await waitFor(() => screen.getByText(wipe ? "No hay nada guardado aparte." : "Entrá con esa cuenta para verlo."));
});

it("what cannot be opened is said above the mail, and not that it was lost", async () => {
  const { store = "" } = signIns.getState().signIns[0] ?? {};
  expect(store).toBe("");
  // Nobody knows whether there is something.
  phone.stores.failing.add("isWritten");
  await show(<FirstScreen />);
  await waitFor(() => screen.getByText("Algo que estabas escribiendo no se puede abrir ahora"), { timeout: 5000 });
  screen.getByText("No se borró nada. Probamos de nuevo cada vez que se abre la app.");
});
