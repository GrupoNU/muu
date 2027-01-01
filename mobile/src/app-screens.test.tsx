import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo, Alert, Dimensions } from "react-native";

import AccountsScreen from "./app/accounts/index";
import ConversationScreen from "./app/conversation";
import ListScreen from "./app/index";
import ScheduledScreen from "./app/scheduled";
import { demoConnections } from "./demo/connections";
import { MailStore } from "./state/mailStore";
import { openStore, renderWith } from "./test/render";

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), dismissAll: jest.fn() };
let mockParams: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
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
    expect(names).toEqual(["archive", "delete", "markRead", "star", "snooze", "move", "labels", "mute", "spam", "select"]);

    await fireEvent(row, "accessibilityAction", { nativeEvent: { actionName: "archive" } });
    await waitFor(() => { expect(screen.queryByRole("button", { name: PLANS })).toBeNull(); });
    // The two that were in the inbox. One's own answer stays in Sent.
    expect(screen.getByText("2 mensajes archivados")).toBeTruthy();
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

describe("what is done to several", () => {
  const PRESS = /Presupuesto de imprenta/;
  const select = async (): Promise<void> => {
    await renderWith(store, <ListScreen />);
    await fireEvent(rowNamed(PLANS), "longPress");
    await fireEvent.press(rowNamed(PRESS));
    expect(screen.getByLabelText("2 seleccionados")).toBeTruthy();
  };
  const more = async (name: string): Promise<void> => {
    await fireEvent.press(screen.getByRole("button", { name: "Más acciones" }));
    await fireEvent.press(screen.getByRole("button", { name }));
  };

  it("moves them to a folder", async () => {
    await select();
    await more("Mover a");
    expect(screen.queryByRole("button", { name: "Pospuestos" })).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Proveedores" }));
    expect(screen.getByText("3 mensajes a Proveedores")).toBeTruthy();
    expect(screen.queryByRole("button", { name: PRESS })).toBeNull();
    expect(screen.getByRole("button", { name: "Redactar" })).toBeTruthy();
  });

  it("shows a label some of them have, and changes only that one", async () => {
    await select();
    await more("Etiquetas");
    const label = (name: string): ReturnType<typeof screen.getByRole> => screen.getByRole("checkbox", { name });
    // On one of the two.
    expect(label("Clientes").props.accessibilityState).toEqual({ checked: "mixed" });
    await fireEvent.press(label("Clientes"));
    expect(label("Clientes").props.accessibilityState).toEqual({ checked: true });
    await fireEvent.press(screen.getByRole("button", { name: "Aplicar" }));
    expect(store.getState().undo).toMatchObject({ verb: { kind: "label", set: { "$label:Clientes": true } }, conversations: 1 });
    expect(rowNamed(/Planos.*etiquetas: Clientes/)).toBeTruthy();
  });

  it("snoozes them until a moment, and says when they come back", async () => {
    await select();
    await more("Posponer");
    await fireEvent.press(screen.getByRole("button", { name: /^Mañana/ }));
    expect(screen.getByText(/^3 mensajes pospuestos hasta \p{L}+, 08:00$/u)).toBeTruthy();
    await store.show({ kind: "mailbox", mailboxId: "snoozed" });
    await waitFor(() => { expect(rowNamed(/Presupuesto de imprenta.*Vuelve \p{L}+, 08:00/u)).toBeTruthy(); });
  });

  it("takes all there are on the list", async () => {
    await select();
    await more("Seleccionar todo");
    expect(store.getState().selection.size).toBe(store.getState().list.rows.length);
  });

  it("does not move, nor label, the mail of two accounts at once", async () => {
    await store.show({ kind: "allInboxes" });
    await renderWith(store, <ListScreen />);
    await fireEvent(rowNamed(PLANS), "longPress");
    await fireEvent.press(rowNamed(/Pedido de semillas/));
    await fireEvent.press(screen.getByRole("button", { name: "Más acciones" }));
    expect(screen.getByRole("button", { name: "Posponer" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Mover a" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Etiquetas" })).toBeNull();
  });

  it("asks before it erases", async () => {
    const alert = jest.spyOn(Alert, "alert");
    await store.act("delete", store.getState().list.rows.slice(0, 1));
    await store.show({ kind: "mailbox", mailboxId: "trash" });
    await renderWith(store, <ListScreen />);
    await fireEvent(rowNamed(PLANS), "accessibilityAction", { nativeEvent: { actionName: "delete" } });
    expect(alert).toHaveBeenCalledWith("Eliminar definitivamente", "¿Eliminar estos 2 mensajes definitivamente? No se puede deshacer.", expect.anything());
    expect(rowNamed(PLANS)).toBeTruthy();
    const [, erase] = alert.mock.calls[0]![2]!;
    await act(() => { erase!.onPress!(); });
    await waitFor(() => { expect(screen.getByText("2 mensajes eliminados definitivamente")).toBeTruthy(); });
    expect(screen.queryByRole("button", { name: "Deshacer" })).toBeNull();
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

  it("archives and goes back", async () => {
    await open(PLANS);
    await fireEvent.press(screen.getByRole("button", { name: "Archivar" }));
    expect(mockRouter.back).toHaveBeenCalled();
    expect(store.getState().undo).toMatchObject({ verb: { kind: "archive" } });
  });

  it("throws away one message, says how many, and brings it back", async () => {
    await open(PLANS);
    await fireEvent.press(screen.getByRole("button", { name: "Opciones de este mensaje" }));
    await fireEvent.press(screen.getByRole("button", { name: "Eliminar este mensaje" }));
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(screen.getByText("1 mensaje a la Papelera")).toBeTruthy();
    // The one before is open now, and it says where the other one is.
    await waitFor(() => { expect(screen.getByText(/Por mí está perfecto/)).toBeTruthy(); });
    expect(screen.queryByText(/Te mando la versión 3/)).toBeNull();
    expect(screen.getByText("1 mensaje de esta conversación está en la Papelera")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Deshacer" }));
    await waitFor(() => { expect(screen.getByText(/Te mando la versión 3/)).toBeTruthy(); });
    expect(screen.queryByText(/está en la Papelera/)).toBeNull();
  });

  it("erases one of those in Trash, and the other stays", async () => {
    const alert = jest.spyOn(Alert, "alert").mockClear();
    await store.act("delete", store.getState().list.rows.slice(0, 1));
    await store.show({ kind: "mailbox", mailboxId: "trash" });
    await open(PLANS);
    await fireEvent.press(screen.getByRole("button", { name: "Opciones de este mensaje" }));
    await fireEvent.press(screen.getByRole("button", { name: "Eliminar este mensaje definitivamente" }));
    expect(alert).toHaveBeenCalledWith("Eliminar definitivamente", "¿Eliminar este mensaje definitivamente? No se puede deshacer.", expect.anything());
    const [, erase] = alert.mock.calls[0]![2]!;
    await act(() => { erase!.onPress!(); });
    await waitFor(() => { expect(screen.queryByText(/Te mando la versión 3/)).toBeNull(); });
    expect(await screen.findByText(/Por mí está perfecto/)).toBeTruthy();
  });

  it("reads the conversation again when nobody knows how it ended", async () => {
    await open(PLANS);
    const client = store.client(store.getState().active!)!;
    const call = client.call.bind(client);
    const lost = jest.spyOn(client, "call").mockImplementation(async (calls, ...rest) => {
      const answer = await call(calls, ...rest);
      if (calls.some(([name]) => name === "Email/set")) throw new Error("no answer");
      return answer;
    });
    await fireEvent.press(screen.getByRole("button", { name: "Opciones de este mensaje" }));
    await fireEvent.press(screen.getByRole("button", { name: "Eliminar este mensaje" }));
    // It was done, and the message is not shown as if it were still here.
    await waitFor(() => { expect(screen.getByText(/^No se pudo saber si se hizo. La lista/)).toBeTruthy(); });
    await waitFor(() => { expect(screen.getByText("1 mensaje de esta conversación está en la Papelera")).toBeTruthy(); });
    expect(screen.queryByText(/Te mando la versión 3/)).toBeNull();
    lost.mockRestore();
  });

  it("says how many went with the whole conversation", async () => {
    await open(PLANS);
    await fireEvent.press(screen.getByRole("button", { name: "Borrar" }));
    expect(mockRouter.back).toHaveBeenCalled();
    expect(store.getState().undo).toMatchObject({ verb: { kind: "delete" }, messages: 2 });
  });

  it("goes on to the next one if the account says so", async () => {
    await store.setPreference(store.getState().active!, { autoAdvance: "older" });
    const next = store.getState().list.rows[1]!;
    await open(PLANS);
    await fireEvent.press(screen.getByRole("button", { name: "Borrar" }));
    expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: "/conversation", params: { account: next.account, email: next.latest.id } });
  });

  it("stars in place, and mutes from the menu", async () => {
    await open(PLANS);
    await fireEvent.press(screen.getByRole("button", { name: "Destacar" }));
    expect(screen.getByRole("button", { name: "Quitar el destaque" })).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Más acciones" }));
    await fireEvent.press(screen.getByRole("button", { name: "Silenciar" }));
    expect(store.getState().undo).toMatchObject({ verb: { kind: "mute" } });
    expect(mockRouter.back).toHaveBeenCalled();
  });
});

describe("what does not go well", () => {
  const erase = (id: string): Promise<unknown> => {
    const { key, ref } = store.account(store.getState().active)!;
    return store.client(key)!.call([["Mailbox/set", { accountId: ref.accountId, destroy: [id] }, "x"]]);
  };

  it("is said above what was done after it, and each goes away by itself", async () => {
    await renderWith(store, <ListScreen />);
    const [first, second] = store.getState().list.rows;
    await act(async () => {
      await erase("proveedores");
      await store.act({ kind: "move", to: "proveedores" }, [first!]);
      await store.act("archive", [second!]);
    });
    expect(screen.getByText("Esa carpeta ya no existe. No se movió nada")).toBeTruthy();
    expect(screen.getByText("1 mensaje archivado")).toBeTruthy();
    expect(rowNamed(PLANS)).toBeTruthy();
    await act(() => { store.dismissFailure(store.getState().failure!.id); });
    expect(screen.queryByText(/Esa carpeta/)).toBeNull();
    expect(screen.getByRole("button", { name: "Deshacer" })).toBeTruthy();
  });

  it("does not say that nothing was done when nobody knows", async () => {
    await renderWith(store, <ListScreen />);
    const call = jest.spyOn(store.client(store.getState().active!)!, "call").mockRejectedValue(new Error("no answer"));
    await act(() => store.act("archive", store.getState().list.rows.slice(0, 1)));
    expect(screen.getByText("No se pudo saber si se hizo. Actualizá la lista cuando vuelva la conexión")).toBeTruthy();
    expect(screen.queryByText("Esa acción no se aplicó")).toBeNull();
    call.mockRestore();
  });

  it("does not offer Spam for one's own mail, nor Snooze in Spam", async () => {
    const offered = async (folder: string, name: RegExp): Promise<string[]> => {
      await store.show({ kind: "mailbox", mailboxId: folder });
      const list = await renderWith(store, <ListScreen />);
      const names = (rowNamed(name).props.accessibilityActions as { name: string }[]).map((one) => one.name);
      await act(async () => { await list.unmount(); });
      return names;
    };
    expect(await offered("sent", /Planos de la casa Rivas/)).not.toContain("spam");
    const spam = await offered("junk", /Usted ha sido elegido/);
    expect(spam).toContain("notSpam");
    expect(spam).not.toContain("snooze");
  });
});

describe("what a server did not send", () => {
  /** With these submissions, that a real server would tell. */
  async function withSubmissions(...submissions: readonly Record<string, unknown>[]): Promise<void> {
    const [link] = demoConnections(Date.now(), 0);
    const { fetchImpl } = link!;
    const telling: typeof fetch = async (input, init) => {
      const answer = await fetchImpl(input, init);
      if (typeof init?.body !== "string" || !init.body.includes("EmailSubmission/get")) return answer;
      const { methodCalls } = JSON.parse(init.body) as { methodCalls: [string, { filter?: { undoStatus?: string } }, string][] };
      const body = (await answer.json()) as { methodResponses: [string, Record<string, unknown>, string][] };
      // Each list is the answer to the query just before it.
      const of = (id: string): string | undefined => methodCalls[methodCalls.findIndex(([, , one]) => one === id) - 1]?.[1].filter?.undoStatus;
      const methodResponses = body.methodResponses.map(([name, args, id]) =>
        name === "EmailSubmission/get" ? [name, { ...args, list: submissions.filter(({ undoStatus }) => undoStatus === (of(id) ?? "pending")) }, id] : [name, args, id],
      );
      return new Response(JSON.stringify({ ...body, methodResponses }), { status: 200 });
    };
    store = new MailStore();
    await store.start([{ ...link!, fetchImpl: telling }]);
  }
  const at = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
  const to = (delivered: string): Record<string, unknown> => ({ "lucia@example.com": { delivered, smtpReply: "550 no" } });
  const EMAIL = "aurora-1";

  it("is said above the list until the person saw it", async () => {
    await withSubmissions(
      { id: "s1", emailId: EMAIL, undoStatus: "final", sendAt: at(-5), deliveryStatus: to("no") },
      { id: "s2", emailId: EMAIL, undoStatus: "pending", sendAt: at(30), scheduled: false, deliveryStatus: null },
    );
    await renderWith(store, <ListScreen />);
    expect(screen.getByText(/no se envió a lucia@example.com/)).toBeTruthy();
    // That one goes away by itself, and has no button.
    expect(screen.getByText(/todavía no salió/)).toBeTruthy();
    const seen = screen.getAllByRole("button", { name: /^Entendido/ });
    expect(seen).toHaveLength(1);
    await fireEvent.press(seen[0]!);
    expect(screen.queryByText(/no se envió a lucia@example.com/)).toBeNull();
    expect(screen.getByText(/todavía no salió/)).toBeTruthy();
  });

  it("is in Scheduled when nobody can tell, with what to do", async () => {
    await withSubmissions(
      { id: "s1", emailId: EMAIL, undoStatus: "pending", sendAt: at(60 * 24), scheduled: true, deliveryStatus: to("unknown") },
      { id: "s2", emailId: EMAIL, undoStatus: "pending", sendAt: at(60 * 48), scheduled: true, restored: true, deliveryStatus: null },
    );
    const list = await renderWith(store, <ListScreen />);
    await fireEvent.press(screen.getByRole("button", { name: "Programados" }));
    expect(mockRouter.push).toHaveBeenCalledWith("/scheduled");
    await act(async () => { await list.unmount(); });
    await renderWith(store, <ScheduledScreen />);
    expect(await screen.findByText(/no se puede saber si este mensaje ya salió/)).toBeTruthy();
    expect(screen.getByText(/este mensaje volvió con ella/)).toBeTruthy();
  });
});

describe("the demonstration", () => {
  it("lets nobody remove what is not there, and is left from the settings", async () => {
    await renderWith(store, <AccountsScreen />);
    expect(screen.queryByRole("button", { name: /Quitar/ })).toBeNull();
  });
});
