import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo, Dimensions } from "react-native";

import SearchScreen from "./app/search";
import { KeptApp } from "./test/keptApp";
import { renderWith } from "./test/render";

const mockRouter = { push: jest.fn(), back: jest.fn() };
let mockConnected = false;
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => mockRouter,
  useFocusEffect: (effect: () => (() => void) | undefined) => {
    jest.requireActual<typeof import("react")>("react").useEffect(effect, [effect]);
  },
}));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: mockConnected }) }));
jest.mock("expo-localization", () => ({ useLocales: () => [{ languageTag: "es-AR" }], useCalendars: () => [{ uses24hourClock: true }] }));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

let bench: KeptApp;
beforeEach(async () => {
  mockConnected = false;
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  bench = await new KeptApp(3).withTexts();
  bench.offline();
});
afterEach(() => bench.end());

const look = async (text: string): Promise<void> => {
  const box = screen.getByLabelText("Buscar en el correo");
  await fireEvent.changeText(box, text);
  await fireEvent(box, "submitEditing", { nativeEvent: { text } });
};
const open = async (): Promise<void> => {
  await renderWith(bench.store, <SearchScreen />);
  await act(() => new Promise((go) => { setTimeout(go, 20); }));
};

it("without a connection finds what is on the phone, says where it looked, and asks the server when it is told to", async () => {
  await open();
  await look("abou");
  await waitFor(() => { expect(screen.getAllByRole("button", { name: /About b/ })).toHaveLength(3); });
  expect(screen.getByRole("alert", { name: /Se buscó solo en este teléfono/ })).toBeTruthy();
  expect(screen.getByText("Todo ese correo está acá.")).toBeTruthy();
  expect(screen.queryByRole("header", { name: "Para buscar hace falta conexión" })).toBeNull();
  bench.server.fault = () => undefined;
  await fireEvent.press(screen.getByRole("button", { name: "Buscar en el servidor" }));
  // It looks for whole words, and has none like that.
  await waitFor(() => { expect(screen.getByRole("header", { name: "Ningún mensaje coincide" })).toBeTruthy(); });
  expect(screen.queryByText(/este teléfono/)).toBeNull();
});

it("says that it was the phone that could not look", async () => {
  jest.spyOn(bench.copy, "search").mockRejectedValue(new Error("disk"));
  await open();
  await look("about");
  await waitFor(() => { expect(screen.getByRole("header", { name: "No se pudo buscar" })).toBeTruthy(); });
  expect(screen.getByText("No hay respuesta del servidor, y este teléfono no pudo leer el correo que guarda.")).toBeTruthy();
  expect(screen.queryByText(/hace falta conexión/)).toBeNull();
});

it("says that there is nothing on the phone, and what the phone cannot look for", async () => {
  await open();
  await look("zorzal");
  await waitFor(() => { expect(screen.getByRole("header", { name: "Nada en este teléfono coincide" })).toBeTruthy(); });
  await look("about cc:bea");
  await waitFor(() => { expect(screen.getByRole("header", { name: "Para esa búsqueda hace falta conexión" })).toBeTruthy(); });
  expect(screen.getByText("Este teléfono no guarda a quién se le mandó copia. Buscá sin cc: ni bcc:.")).toBeTruthy();
});
