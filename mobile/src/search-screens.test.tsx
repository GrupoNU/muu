import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo, BackHandler, Button, Dimensions } from "react-native";

import { useDemo } from "./mail/MailProvider";
import SearchScreen from "./app/search";
import type { MailStore } from "./state/mailStore";
import { openStore, renderWith } from "./test/render";

const mockRouter = { push: jest.fn(), back: jest.fn() };
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => mockRouter,
  useFocusEffect: (effect: () => (() => void) | undefined) => {
    jest.requireActual<typeof import("react")>("react").useEffect(effect, [effect]);
  },
}));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

let store: MailStore;
let back: Parameters<typeof BackHandler.addEventListener>[1][] = [];
beforeEach(async () => {
  jest.clearAllMocks();
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  back = [];
  jest.spyOn(BackHandler, "addEventListener").mockImplementation((_, go) => {
    back.push(go);
    return { remove: () => { back = back.filter((one) => one !== go); } };
  });
  store = await openStore();
});

const box = () => screen.getByLabelText("Buscar en el correo");
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const type = async (text: string): Promise<void> => { await fireEvent.changeText(box(), text); };
const look = async (text: string): Promise<void> => {
  await type(text);
  await fireEvent(box(), "submitEditing", { nativeEvent: { text } });
};
const goBack = async (): Promise<void> => { await act(() => { back.at(-1)?.({} as never); }); };
const open = async (): Promise<void> => {
  await renderWith(store, <SearchScreen />);
  // The people of the account are read once.
  await act(() => new Promise((go) => { setTimeout(go, 20); }));
};

function Network() {
  const { offline, setOffline } = useDemo();
  return <Button title="network" onPress={() => { setOffline(!offline); }} />;
}

describe("while somebody writes", () => {
  it("suggests people, and asks for nothing until they say so", async () => {
    await open();
    const search = jest.spyOn(store, "search");
    await type("luc");
    expect(button("Lucía Ferreyra, lucia@example.com")).toBeTruthy();
    expect(search).not.toHaveBeenCalled();
    await fireEvent.press(button("Lucía Ferreyra, lucia@example.com"));
    expect(box().props.value).toBe("from:lucia@example.com");
    await waitFor(() => { expect(button(/Planos de la casa Rivas/)).toBeTruthy(); });
    expect(screen.getByText("De: también encuentra correos que lo nombran en el texto.")).toBeTruthy();
  });

  it("remembers what was looked for, and forgets it when told", async () => {
    await open();
    expect(screen.getByText("Escribí un nombre, un asunto o una palabra.")).toBeTruthy();
    await look("ladrillo");
    await fireEvent.press(button("Limpiar la búsqueda"));
    expect(screen.getByRole("header", { name: "Tus últimas búsquedas" })).toBeTruthy();
    await fireEvent.press(button("ladrillo"));
    await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
    await fireEvent.press(button("Limpiar la búsqueda"));
    await fireEvent.press(button("Borrar búsquedas recientes"));
    await waitFor(() => { expect(screen.queryByRole("button", { name: "ladrillo" })).toBeNull(); });
  });

  it("looks for all that was typed, also by who is faster than the screen", async () => {
    await open();
    await type("ladr");
    await fireEvent(box(), "submitEditing", { nativeEvent: { text: "ladrillo" } });
    expect(box().props.value).toBe("ladrillo");
    await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
  });

  it("completes an operator, and then its values", async () => {
    await open();
    await type("casa la");
    await fireEvent.press(button("label:, Etiqueta"));
    expect(box().props.value).toBe("casa label:");
    await fireEvent.press(button("Obras"));
    expect(box().props.value).toBe("casa label:Obras");
  });
});

describe("the filters", () => {
  it("write their operator, say what they are, and go away with a tap", async () => {
    await open();
    await look("casa");
    await fireEvent.press(button("Filtrar: Adjunto"));
    expect(box().props.value).toBe("has:attachment casa");
    await waitFor(() => { expect(button(/Planos de la casa Rivas/)).toBeTruthy(); });
    await fireEvent.press(button("Quitar el filtro Con adjunto"));
    expect(box().props.value).toBe("casa");
    await fireEvent.press(button("Filtrar: Fecha"));
    await fireEvent.press(button("Últimos 7 días"));
    expect(button("Quitar el filtro Últimos 7 días")).toBeTruthy();
    await fireEvent.press(button("Filtrar: De"));
    expect(box().props.value).toMatch(/casa from:$/);
    expect(button("Lucía Ferreyra, lucia@example.com")).toBeTruthy();
  });

  it("alone look everywhere", async () => {
    await open();
    await fireEvent.press(button("Filtrar: Sin leer"));
    await waitFor(() => { expect(button(/Presupuesto de imprenta/)).toBeTruthy(); });
    expect(screen.queryByText("Solo en Recibidos")).toBeNull();
    expect(screen.getByRole("header", { name: "En todo tu correo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Usted ha sido elegido/ })).toBeNull();
  });

  it("alone look in the Inbox of a server that knows no more, and say so", async () => {
    const make = store.searchFor.bind(store);
    jest.spyOn(store, "searchFor").mockImplementation((text) => ({ ...make(text), filtersAlone: false }));
    await open();
    await fireEvent.press(button("Filtrar: Sin leer"));
    await waitFor(() => { expect(screen.getByText("Solo en Recibidos")).toBeTruthy(); });
    expect(button(/Presupuesto de imprenta/)).toBeTruthy();
  });
});

describe("what was found", () => {
  it("has its words marked, and is said whole", async () => {
    await open();
    await look("ladrillo");
    await waitFor(() => { expect(screen.getByText(/^ladrillo/i)).toBeTruthy(); });
    expect(screen.getByRole("header", { name: "En todo tu correo" })).toBeTruthy();
    expect(String(button(/Materiales para la fachada/).props.accessibilityLabel)).toMatch(/ladrillo/i);
  });

  it("is never under other words", async () => {
    await open();
    await look("ladrillo");
    await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
    await type("ladrillos");
    expect(screen.queryByRole("button", { name: /Materiales para la fachada/ })).toBeNull();
    // Back goes to what was found, and only then out of here.
    await goBack();
    expect(box().props.value).toBe("ladrillo");
    expect(button(/Materiales para la fachada/)).toBeTruthy();
    expect(back).toHaveLength(0);
  });

  it("can be chosen, and everything done to it, with undo", async () => {
    await open();
    await look("ladrillo");
    await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
    await fireEvent(button(/Materiales para la fachada/), "longPress");
    expect(screen.getByLabelText("1 seleccionado")).toBeTruthy();
    await goBack();
    expect(screen.queryByLabelText("1 seleccionado")).toBeNull();
    await fireEvent(button(/Materiales para la fachada/), "longPress");
    await fireEvent.press(button("Borrar"));
    await waitFor(() => { expect(screen.getByText("Ningún mensaje coincide")).toBeTruthy(); });
    await fireEvent.press(button("Deshacer"));
    await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
  });

  it("opens a draft where it is written", async () => {
    await open();
    await look("cemento");
    await waitFor(() => { expect(button(/Pedido de cemento/)).toBeTruthy(); });
    await fireEvent.press(button(/Pedido de cemento/));
    expect(mockRouter.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/compose" }));
  });
});

describe("when there is nothing to show", () => {
  it("says it, and looks in Spam and Trash if asked", async () => {
    await open();
    await look("elegido");
    await waitFor(() => { expect(screen.getByRole("header", { name: "Ningún mensaje coincide" })).toBeTruthy(); });
    await fireEvent.press(button("Incluir Spam y Papelera"));
    expect(box().props.value).toBe("in:anywhere elegido");
    await waitFor(() => { expect(button(/Usted ha sido elegido/)).toBeTruthy(); });
    expect(screen.queryByRole("button", { name: "Incluir Spam y Papelera" })).toBeNull();
  });

  it("says why it cannot be searched for, and names what it could not use", async () => {
    await open();
    await look("in:nada casa");
    expect(screen.getByRole("header", { name: "Eso no se puede buscar" })).toBeTruthy();
    expect(screen.getByText("No hay ninguna carpeta que se llame «nada».")).toBeTruthy();
    await look("filename:pdf casa");
    await waitFor(() => { expect(screen.getByText("Una parte de esa búsqueda no se pudo usar")).toBeTruthy(); });
    expect(button(/Planos de la casa Rivas/)).toBeTruthy();
  });

  it("says that it needs a connection, and goes on when there is one", async () => {
    await renderWith(store, <><Network /><SearchScreen /></>);
    await fireEvent.press(button("network"));
    await look("ladrillo");
    expect(screen.getByRole("header", { name: "Para buscar hace falta conexión" })).toBeTruthy();
    await fireEvent.press(button("network"));
    await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
  });

  it("tells a server that fails from one that is not there", async () => {
    await open();
    const client = store.client(store.getState().active!)!;
    const call = jest.spyOn(client, "call").mockRejectedValue(new TypeError("offline"));
    await look("ladrillo");
    await waitFor(() => { expect(screen.getByRole("header", { name: "Para buscar hace falta conexión" })).toBeTruthy(); });
    call.mockRejectedValue(new Error("500"));
    await fireEvent.press(button("Probar de nuevo"));
    await waitFor(() => { expect(screen.getByRole("header", { name: "No se pudo buscar" })).toBeTruthy(); });
    call.mockRestore();
    await fireEvent.press(button("Probar de nuevo"));
    await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
  });
});

it("gives the list back when it is left", async () => {
  const before = store.getState();
  const { unmount } = await renderWith(store, <SearchScreen />);
  await look("ladrillo");
  await waitFor(() => { expect(button(/Materiales para la fachada/)).toBeTruthy(); });
  await unmount();
  expect(store.getState()).toMatchObject({ view: before.view, list: { rows: before.list.rows } });
});
