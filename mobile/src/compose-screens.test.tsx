import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo, Alert, Dimensions, type AlertButton } from "react-native";

import ComposeRoute from "./app/compose";
import ConversationScreen from "./app/conversation";
import ListScreen from "./app/index";
import ScheduledScreen from "./app/scheduled";
import SignatureScreen from "./app/settings/signature";
import { SendBar } from "./compose/SendBar";
import type { MailStore } from "./state/mailStore";
import { openStore, renderWith } from "./test/render";

const mockRouter = { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn(), replace: jest.fn() };
let mockParams: Record<string, string> = {};
let mockNetwork = { isConnected: true };
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  useFocusEffect: () => undefined,
  usePathname: () => "/conversation",
}));
jest.mock("expo-network", () => ({ useNetworkState: () => mockNetwork }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

let store: MailStore;
/** The last question of the system's own dialog. */
let asked: { title: string; buttons: readonly AlertButton[] } | undefined;
beforeEach(async () => {
  jest.clearAllMocks();
  mockParams = {};
  mockNetwork = { isConnected: true };
  asked = undefined;
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  jest.spyOn(Alert, "alert").mockImplementation((title, _body, buttons) => {
    asked = { title: title ?? "", buttons: buttons ?? [] };
  });
  store = await openStore();
});

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp): Promise<void> => fireEvent.press(button(name));
const active = (): string => store.getState().active ?? "";
const answerWith = async (text: string): Promise<void> => {
  const chosen = asked?.buttons.find((one) => one.text === text);
  expect(chosen).toBeDefined();
  await act(async () => {
    chosen?.onPress?.();
    await Promise.resolve();
  });
};
/** What the server of the active account holds in a folder. */
async function inside(role: string): Promise<readonly Record<string, unknown>[]> {
  const account = store.account(store.getState().active);
  const client = account === undefined ? undefined : store.client(account.key);
  const mailbox = store.mailboxes(account?.key ?? ("" as never)).find((one) => one.role === role)?.id;
  const response = await client?.call([
    ["Email/query", { accountId: account?.ref.accountId, filter: { inMailbox: mailbox }, limit: 100 }, "q"],
    ["Email/get", { accountId: account?.ref.accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" } }, "g"],
  ]);
  return response?.methodResponses[1]?.[1].list as readonly Record<string, unknown>[];
}

describe("a new message", () => {
  it("is written, sent and announced, and can be called back", async () => {
    await renderWith(store, <><ComposeRoute /><SendBar /></>);
    await fireEvent.changeText(await screen.findByLabelText("Para"), "lucia@obras.example.com, ");
    expect(button("lucia@obras.example.com")).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("Asunto"), "Para el lunes\nBcc: otro@example.com");
    await fireEvent.changeText(screen.getByLabelText("Escribí tu mensaje"), "Hola Lucía");
    await press("Enviar");
    expect(mockRouter.back).toHaveBeenCalled();
    await waitFor(() => { expect(screen.getByText("Enviando…")).toBeTruthy(); });
    const sent = (await inside("sent")).find(({ subject }) => String(subject).startsWith("Para el lunes"));
    // One line, whatever was pasted.
    expect(sent).toMatchObject({ subject: "Para el lunes Bcc: otro@example.com", to: [{ email: "lucia@obras.example.com" }] });

    await press("Deshacer");
    await waitFor(() => { expect(mockRouter.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/compose" })); });
    expect((await inside("sent")).some(({ subject }) => String(subject).startsWith("Para el lunes"))).toBe(false);
  });

  it("says that it did not leave when there is no connection, and never that it was sent", async () => {
    await renderWith(store, <><ComposeRoute /><SendBar /></>);
    await fireEvent.changeText(await screen.findByLabelText("Para"), "lucia@obras.example.com ");
    await fireEvent.changeText(screen.getByLabelText("Asunto"), "Sin red");
    const client = store.client(store.getState().active!)!;
    const call = jest.spyOn(client, "call").mockRejectedValue(new TypeError("offline"));
    await press("Enviar");
    expect(await screen.findByText("Todavía no se envió. Sale cuando vuelva la conexión")).toBeTruthy();
    expect(screen.queryByText("Enviado")).toBeNull();
    call.mockRestore();
    await press("Deshacer");
    await waitFor(() => { expect(mockRouter.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/compose" })); });
    expect((await inside("sent")).some(({ subject }) => subject === "Sin red")).toBe(false);
  });

  it("does not leave without anybody, nor with an address that is not one", async () => {
    await renderWith(store, <ComposeRoute />);
    await fireEvent.changeText(await screen.findByLabelText("Asunto"), "Hola");
    await press("Enviar");
    expect(asked?.title).toBe("El mensaje no se envió");
    await fireEvent.changeText(screen.getByLabelText("Para"), "lucia@");
    await press("Enviar");
    expect(asked?.title).toBe("El mensaje no se envió");
    expect(button("lucia@: no es una dirección completa")).toBeTruthy();
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it("counts what was still being typed when Send was pressed", async () => {
    await renderWith(store, <ComposeRoute />);
    await fireEvent.changeText(await screen.findByLabelText("Asunto"), "Con apuro");
    await fireEvent.changeText(screen.getByLabelText("Para"), "lucia@obras.example.com");
    await press("Enviar");
    await waitFor(async () => {
      expect((await inside("sent")).find(({ subject }) => subject === "Con apuro")).toMatchObject({ to: [{ email: "lucia@obras.example.com" }] });
    });
  });

  it("asks before going without a subject", async () => {
    await renderWith(store, <ComposeRoute />);
    await fireEvent.changeText(await screen.findByLabelText("Para"), "lucia@obras.example.com ");
    await press("Enviar");
    expect(asked?.title).toBe("¿Enviarlo sin asunto?");
    expect(mockRouter.back).not.toHaveBeenCalled();
    await answerWith("Enviar");
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it("suggests whoever this account knows, and names their whole address", async () => {
    await renderWith(store, <ComposeRoute />);
    const box = await screen.findByLabelText("Para");
    await fireEvent(box, "focus");
    await fireEvent.changeText(box, "tom");
    const found = await screen.findByRole("button", { name: /Tomás Rivero, tomas@/ });
    await fireEvent.press(found);
    expect(button(/Tomás Rivero, tomas@/)).toBeTruthy();
    expect(screen.getByText("Tomás")).toBeTruthy();
  });

  it("is kept as a draft when it is closed, and thrown away only when asked", async () => {
    const { unmount } = await renderWith(store, <ComposeRoute />);
    await fireEvent.changeText(await screen.findByLabelText("Asunto"), "A medias");
    await press("Más acciones");
    await press("Descartar");
    expect(asked?.title).toBe("¿Descartar este borrador?");
    await answerWith("Seguir escribiendo");
    await act(async () => { await unmount(); });
    await waitFor(async () => {
      expect((await inside("drafts")).some(({ subject }) => subject === "A medias")).toBe(true);
    });
  });
});

describe("answering", () => {
  const plans = () => store.getState().list.rows.find(({ latest }) => latest.subject === "Re: Planos de la casa Rivas")!;

  it("writes to who wrote, or to everybody, and never to oneself", async () => {
    mockParams = { account: active(), email: plans().latest.id, intent: "replyAll" };
    await renderWith(store, <ComposeRoute />);
    expect((await screen.findByLabelText("Asunto")).props.value).toBe("Re: Planos de la casa Rivas");
    expect(button(/Lucía Ferreyra, lucia@/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /ana@aurora.example.com/ })?.props.accessibilityLabel).toBe("De: ana@aurora.example.com");
    await press("Enviar");
    await waitFor(async () => {
      const [sent] = (await inside("sent")).filter(({ id }) => String(id).startsWith("made"));
      expect(sent).toMatchObject({ threadId: plans().threadId, inReplyTo: [expect.stringContaining("@")] });
    });
  });

  it("shows the quotation, and lets it be left out", async () => {
    mockParams = { account: active(), email: plans().latest.id, intent: "reply" };
    await renderWith(store, <ComposeRoute />);
    await fireEvent.press(await screen.findByRole("button", { name: "Quitar el texto citado" }));
    expect(screen.queryByRole("button", { name: "Quitar el texto citado" })).toBeNull();
  });

  it("goes on with a draft in Drafts instead of answering it", async () => {
    await store.show({ kind: "mailbox", mailboxId: store.mailboxes(store.getState().active!).find(({ role }) => role === "drafts")!.id });
    const [row] = store.getState().list.rows;
    await renderWith(store, <ListScreen />);
    await press(new RegExp(row?.latest.subject ?? "-"));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: "/compose",
      params: { account: active(), email: row?.latest.id, intent: "draft" },
    });
  });

  it("offers it for each message, in its own menu", async () => {
    mockParams = { account: active(), email: plans().latest.id };
    await renderWith(store, <ConversationScreen />);
    const menus = await screen.findAllByRole("button", { name: "Más acciones" });
    await fireEvent.press(menus.at(-1)!);
    // The other one is the button at the foot, for the newest message.
    await fireEvent.press(screen.getAllByRole("button", { name: "Responder a todos" }).at(-1)!);
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: "/compose",
      params: { account: active(), email: plans().latest.id, intent: "replyAll" },
    });
  });
});

describe("a message with a date", () => {
  it("is listed, and has to be cancelled before it is changed", async () => {
    const account = store.account(store.getState().active)!;
    const client = store.client(account.key)!;
    const first = await renderWith(store, <ComposeRoute />);
    await fireEvent.changeText(await screen.findByLabelText("Para"), "lucia@obras.example.com ");
    await fireEvent.changeText(screen.getByLabelText("Asunto"), "Con fecha");
    await press("Más acciones");
    await press("Programar envío");
    await press(/^Mañana a la mañana, /);
    await waitFor(async () => {
      expect((await inside("drafts")).some(({ subject }) => subject === "Con fecha")).toBe(true);
    });
    expect((await inside("sent")).some(({ subject }) => subject === "Con fecha")).toBe(false);
    await act(async () => { await first.unmount(); });

    await renderWith(store, <ScheduledScreen />);
    await screen.findAllByRole("button", { name: "Cancelar envío" });
    expect(screen.getByText("Con fecha")).toBeTruthy();
    const response = await client.call([["EmailSubmission/get", { accountId: account.ref.accountId, ids: null }, "s"]]);
    const [submission] = response.methodResponses[0]?.[1].list as { emailId: string }[];
    mockParams = { account: account.key, email: submission?.emailId ?? "", intent: "draft" };
    await renderWith(store, <ComposeRoute />);
    await fireEvent.press(await screen.findByRole("button", { name: "Cancelar el envío y editar" }));
    expect(await screen.findByLabelText("Asunto")).toBeTruthy();
    const after = await client.call([["EmailSubmission/get", { accountId: account.ref.accountId, ids: null }, "s"]]);
    expect((after.methodResponses[0]?.[1].list as { emailId: string; undoStatus: string }[]).find(({ emailId }) => emailId === submission?.emailId)?.undoStatus).toBe("canceled");
  });
});

it("says that a mailbox only for reading does not write, and asks its server for nothing", async () => {
  const account = store.account(store.getState().active)!;
  jest.spyOn(store, "account").mockReturnValue({ ...account, readOnly: true });
  const call = jest.spyOn(store.client(account.key)!, "call");
  mockParams = { account: account.key, email: "x", intent: "reply" };
  await renderWith(store, <ComposeRoute />);
  expect(await screen.findByText("Esta casilla es solo para leer")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Enviar" })).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

it("says above the list what did not leave, and why, and opens it to correct it", async () => {
  await renderWith(store, <><ComposeRoute /><ListScreen /></>);
  await fireEvent.changeText(await screen.findByLabelText("Para"), "lucia@obras.example.com, ines@obras.example.com ");
  await fireEvent.changeText(screen.getByLabelText("Asunto"), "Sin red");
  const client = store.client(store.getState().active!)!;
  const call = jest.spyOn(client, "call").mockRejectedValue(new TypeError("offline"));
  await press("Enviar");
  expect(await screen.findByText(/lucia@obras.example.com e ines@obras.example.com/)).toBeTruthy();
  expect(screen.getByText("Todavía no se envió. Sale cuando vuelva la conexión, con la app abierta.")).toBeTruthy();
  call.mockRestore();
  await press(/^Cancelar: /);
  await waitFor(() => { expect(mockRouter.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/compose" })); });
});

it("says it too when the account cannot be opened", async () => {
  await renderWith(store, <><ComposeRoute /><ListScreen /></>);
  await fireEvent.changeText(await screen.findByLabelText("Para"), "lucia@obras.example.com ");
  await fireEvent.changeText(screen.getByLabelText("Asunto"), "En espera");
  const account = store.account(store.getState().active)!;
  await act(async () => {
    store.setTrouble(account.ref.signInId, { kind: "blocked", code: "suspended" });
    await Promise.resolve();
  });
  await press("Enviar");
  expect(await screen.findByText("Todavía no se envió. Sale cuando vuelva la conexión, con la app abierta.")).toBeTruthy();
});

it("carries the signature of this phone when there is one", async () => {
  const { unmount } = await renderWith(store, <SignatureScreen />);
  await act(async () => { await Promise.resolve(); });
  await fireEvent(screen.getByRole("switch", { name: "Una firma para este teléfono" }), "valueChange", true);
  await fireEvent.changeText(screen.getByLabelText("Firma del celular"), "Ana, desde la obra");
  expect(screen.getByDisplayValue("Ana, desde la obra")).toBeTruthy();
  await act(async () => { await unmount(); });
});
