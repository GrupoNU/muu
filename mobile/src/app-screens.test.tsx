import { fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo, Dimensions } from "react-native";

import AddAccountScreen from "./app/accounts/add";
import ConversationScreen from "./app/conversation";
import ListScreen from "./app/index";
import type { MailStore } from "./state/mailStore";
import { openStore, renderWith } from "./test/render";

const mockRouter = { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() };
let mockParams: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  useFocusEffect: () => undefined,
}));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
// FlashList measures before it draws, and nothing has a size here.
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

/** The system's text size. React Native's own mock says 2. */
function textSize(fontScale: number): void {
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale } });
}

let store: MailStore;
beforeEach(async () => {
  jest.clearAllMocks();
  textSize(1);
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  store = await openStore();
});

const rowNamed = (name: RegExp): ReturnType<typeof screen.getByRole> =>
  screen.getByRole("button", { name });
const PLANS = /Planos de la casa Rivas/;

describe("the inbox", () => {
  it("says everything a row shows, in one sentence", async () => {
    await renderWith(store, <ListScreen />);
    const label = String(rowNamed(PLANS).props.accessibilityLabel);
    for (const part of ["Sin leer", "yo, Tomás, Lucía", "3 mensajes", "Tiene un adjunto"]) {
      expect(label).toContain(part);
    }
    expect(screen.getByText("Clientes")).toBeTruthy();
    expect(screen.getByText("planta-v3.pdf")).toBeTruthy();
  });

  it("offers every gesture as an accessible action, and archives with undo", async () => {
    await renderWith(store, <ListScreen />);
    const row = rowNamed(PLANS);
    const names = (row.props.accessibilityActions as { name: string }[]).map(({ name }) => name);
    expect(names).toEqual(["archive", "delete", "markRead", "star", "select"]);

    await fireEvent(row, "accessibilityAction", { nativeEvent: { actionName: "archive" } });
    await waitFor(() => { expect(screen.queryByRole("button", { name: PLANS })).toBeNull(); });
    expect(screen.getByText("Correo archivado")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Deshacer" }));
    await waitFor(() => { expect(rowNamed(PLANS)).toBeTruthy(); });
  });

  it("opens a conversation with a tap, and selects with a long press", async () => {
    await renderWith(store, <ListScreen />);
    await fireEvent.press(rowNamed(PLANS));
    expect(mockRouter.push).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/conversation" }),
    );
    await fireEvent(rowNamed(PLANS), "longPress");
    expect(screen.getByLabelText("1 seleccionado")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Redactar" })).toBeNull();
  });

  it("changes shape when the text is very large, and loses nothing", async () => {
    textSize(2);
    await renderWith(store, <ListScreen />);
    expect(screen.queryByText("Clientes")).toBeNull();
    expect(rowNamed(/Presupuesto de imprenta.*etiquetas: Clientes/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Redactar" })).toBeTruthy();
    expect(screen.queryByText("Redactar")).toBeNull();
  });

  it("is happy when nothing is left", async () => {
    const small = await openStore(0);
    await small.act("archive", small.getState().list.rows);
    await renderWith(small, <ListScreen />);
    expect(screen.getByRole("header", { name: "Todo al día" })).toBeTruthy();
  });

  it("names every button", async () => {
    await renderWith(store, <ListScreen />);
    for (const name of ["Abrir el menú", "Redactar", /Aurora Arquitectura. Cambiar de cuenta/]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
  });
});

describe("the menu and the accounts", () => {
  it("lists folders, labels and unread counts, and goes there", async () => {
    await renderWith(store, <ListScreen />);
    await fireEvent.press(screen.getByRole("button", { name: "Abrir el menú" }));
    for (const name of ["Todas las bandejas, 5 sin leer", "Recibidos, 3 sin leer", "Borradores, 2 borradores", "Obras", "Proveedores", "Ajustes"]) {
      expect(screen.getByRole("menuitem", { name })).toBeTruthy();
    }
    await fireEvent.press(screen.getByRole("menuitem", { name: "Destacados" }));
    await waitFor(() => { expect(store.getState().view).toEqual({ kind: "starred" }); });
  });

  it("changes company, and shows both together", async () => {
    await renderWith(store, <ListScreen />);
    const switcher = /Cambiar de cuenta/;
    await fireEvent.press(screen.getByRole("button", { name: switcher }));
    await fireEvent.press(screen.getByRole("button", { name: /Cooperativa Litoral, ana@litoral/ }));
    await waitFor(() => { expect(rowNamed(/Pedido de semillas/)).toBeTruthy(); });

    await fireEvent.press(screen.getByRole("button", { name: switcher }));
    await fireEvent.press(screen.getByRole("button", { name: "Todas las bandejas, 5 sin leer" }));
    await waitFor(() => { expect(rowNamed(/Pedido de semillas.*en Cooperativa Litoral/)).toBeTruthy(); });
    expect(rowNamed(/Planos.*en Aurora Arquitectura/)).toBeTruthy();
  });
});

describe("the reader", () => {
  const open = async (subject: RegExp): Promise<void> => {
    const row = store.getState().list.rows.find(({ latest }) => subject.test(latest.subject ?? ""))!;
    mockParams = { account: row.account, email: row.latest.id };
    await renderWith(store, <ConversationScreen />);
    await waitFor(() => { expect(screen.getByRole("header", { name: subject })).toBeTruthy(); });
  };

  it("shows the newest message whole and the older ones folded", async () => {
    await open(PLANS);
    expect(screen.getByText(/Te mando la versión 3/)).toBeTruthy();
    expect(screen.queryByText(/> Me parece que el comedor/)).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Mostrar el contenido recortado" }));
    expect(screen.getByText(/> Me parece que el comedor/)).toBeTruthy();
  });

  it("marks it as read, in the list too", async () => {
    await open(PLANS);
    await waitFor(() => {
      const inbox = store.mailboxes(store.getState().active!).find((m) => m.role === "inbox");
      expect(inbox?.unreadThreads).toBe(2);
    });
  });

  it("never draws HTML", async () => {
    await open(/Cinco casas/);
    expect(screen.getByText(/tiene un formato/)).toBeTruthy();
    expect(screen.queryByText(/<h1>/)).toBeNull();
  });

  it("archives and goes back", async () => {
    await open(PLANS);
    await fireEvent.press(screen.getByRole("button", { name: "Archivar" }));
    expect(mockRouter.back).toHaveBeenCalled();
    expect(store.getState().undo).toMatchObject({ kind: "archive" });
  });
});

describe("adding an account", () => {
  it("takes nothing: no field to write in, and no password anywhere", async () => {
    await renderWith(store, <AddAccountScreen />);
    expect(screen.getByText("Todavía no está conectado")).toBeTruthy();
    expect(screen.root!.queryAll((node) => node.type === "TextInput")).toHaveLength(0);
  });
});
