import type { FakeMuu } from "@muu/core/testing/fakeMuu";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AccessibilityInfo, Dimensions, Share } from "react-native";

import { SignIns } from "./accounts/signIns";
import AccountsScreen from "./app/accounts/index";
import ConversationScreen from "./app/conversation";
import FirstScreen from "./app/index";
import type { DemoServerData } from "./demo/server";
import { inMemory, RecentSearches, type PrivatePlace } from "./settings/recentSearches";
import { MailStore } from "./state/mailStore";
import { renderWith } from "./test/render";
import { companyMuu, TestPhone } from "./test/phone";

const mockRouter = { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() };
let mockParams: Record<string, string> = {};
/** The address the system opened the app with. */
let mockAnswer: string | null = null;
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  useFocusEffect: () => undefined,
}));
jest.mock("expo-linking", () => ({
  addEventListener: () => ({ remove: () => undefined }),
  getLinkingURL: () => mockAnswer,
  clearInitialURL: () => undefined,
}));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

const ANA = "ana@aurora.example.com";
const HOST = "correo.aurora.example.com";
const PLANS = /Planos de la casa Rivas/;

let aurora: FakeMuu;
let litoral: FakeMuu;
let phone: TestPhone;
let signIns: SignIns;

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  mockAnswer = null;
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  start(companyMuu(0), companyMuu(1));
});

function start(first: FakeMuu, second: FakeMuu): void {
  [aurora, litoral] = [first, second];
  phone = new TestPhone(aurora, litoral);
  phone.person = (url) => Promise.resolve(aurora.signInAt(url, ANA));
  signIns = new SignIns(phone);
}

const button = (name: string | RegExp): ReturnType<typeof screen.getByRole> => screen.getByRole("button", { name });
const press = (name: string | RegExp): Promise<void> => fireEvent.press(button(name));
const title = (name: string | RegExp): Promise<unknown> =>
  waitFor(() => screen.getByRole("header", { name }), { timeout: 5000 });

async function type(address: string): Promise<void> {
  await fireEvent.changeText(await waitFor(() => screen.getByLabelText("Tu dirección de correo")), address);
  await press(/Continuar|Probar de nuevo/);
}

let place: PrivatePlace;
let searches: RecentSearches;
/** Somebody looked for something here. */
async function lookFor(text: string): Promise<void> {
  await act(() => {
    searches.add([signIns.getState().signIns[0]!.accounts[0]!.ref], text);
  });
  await waitFor(async () => { expect(await place.read()).toContain(text); });
}

async function enter(): Promise<void> {
  place = inMemory();
  searches = new RecentSearches(place);
  await renderWith(undefined, <FirstScreen />, signIns, undefined, undefined, searches);
  await type(ANA);
  await title("Encontramos tu correo");
  await press("Abrir la página");
  await waitFor(() => button(PLANS), { timeout: 5000 });
}

describe("the first screen", () => {
  it("asks for an address, and for no password", async () => {
    await renderWith(undefined, <FirstScreen />, signIns);
    await title("Agregá tu cuenta y listo");
    const fields = screen.root!.queryAll((node) => node.type === "TextInput");
    expect(fields).toHaveLength(1);
    expect(fields[0]?.props.secureTextEntry).toBeFalsy();
  });

  it("opens the demonstration, and comes back from it", async () => {
    await renderWith(undefined, <FirstScreen />, signIns);
    await title("Agregá tu cuenta y listo");
    await press("Ver la demostración");
    await waitFor(() => button(PLANS));
  });

  it("does not take what is not an address", async () => {
    await renderWith(undefined, <FirstScreen />, signIns);
    await type("ana");
    expect(screen.getByText(/Revisá la dirección/)).toBeTruthy();
  });

  it("says there is no internet and keeps the address", async () => {
    phone.online = false;
    await renderWith(undefined, <FirstScreen />, signIns);
    await type(ANA);
    await waitFor(() => screen.getByText("Ahora no hay internet"));
    expect(screen.getByLabelText("Tu dirección de correo").props.value).toBe(ANA);
    phone.online = true;
    await press("Probar de nuevo");
    await title("Encontramos tu correo");
  });
});

describe("adding an account", () => {
  it("shows the host, waits for a tap, and ends in the real mail", async () => {
    await renderWith(undefined, <FirstScreen />, signIns);
    await type(ANA);
    await title("Encontramos tu correo");
    expect(screen.getByText(HOST)).toBeTruthy();
    expect(phone.pages).toEqual([]);
    await press("Abrir la página");
    await waitFor(() => button(PLANS), { timeout: 5000 });
    expect(phone.pages).toHaveLength(1);
    expect(button("Cuenta: Aurora Arquitectura. Cambiar de cuenta")).toBeTruthy();
  });

  it("asks, without a brand and without a yes that stands out, when it is not certain", async () => {
    const confirm = async (reason: "delegated" | "unverified" | "guessed" | "from_the_future"): Promise<string[]> => {
      const at = new SignIns(phone);
      jest.spyOn(at, "discover").mockResolvedValue({
        status: "confirm",
        domain: "aurora.example.com",
        reason: reason as "guessed",
        server: { host: "correo.proveedor.example.net" } as never,
      });
      const view = await renderWith(undefined, <FirstScreen />, at);
      await type(ANA);
      await waitFor(() => screen.getByText("correo.proveedor.example.net"));
      expect(screen.queryByText(/Aurora Arquitectura/)).toBeNull();
      const [yes, no] = [button("Sí, abrir la página"), button("No, usar otra dirección")];
      expect(yes.props.style).toEqual(no.props.style);
      const headers = screen.getAllByRole("header").map((node) => String(node.props.children));
      await view.unmount();
      return headers;
    };
    const delegated = await confirm("delegated");
    const unverified = await confirm("unverified");
    expect(delegated).toEqual(["¿Tu correo está acá?"]);
    expect(unverified).toEqual(["No pudimos comprobar esta página"]);
    // A reason this app does not know is the most careful one.
    expect(await confirm("from_the_future")).toEqual(unverified);
  });

  it("has a message ready when the company has none", async () => {
    const share = jest.spyOn(Share, "share").mockResolvedValue({ action: "sharedAction", activityType: undefined });
    await renderWith(undefined, <FirstScreen />, signIns);
    const online = jest.spyOn(phone, "fetchImpl");
    online.mockImplementation(() => Promise.resolve(new Response("", { status: 404 })));
    await type("ana@norte.example.com");
    await title(/Tu empresa puede sumarse a/);
    await press("Mandarle el mensaje");
    expect(share.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining("norte.example.com") as string,
    });
    expect(JSON.stringify(share.mock.calls)).not.toContain("ana@");
  });

  it.each([
    [{ error: "invalid_grant", muu_code: "code_invalid" }, "Empecemos de nuevo", undefined],
    [
      { error: "invalid_grant", muu_code: "account_unavailable", muu_reason: "too_many_devices" },
      "Hay demasiados dispositivos",
      undefined,
    ],
    [{ error: "invalid_dpop_proof", muu_code: "clock_skew" }, "Revisá la fecha y la hora", undefined],
    [{ error: "invalid_grant", muu_code: "nobody_knows" }, "No pudimos entrar", "Código: nobody_knows"],
  ])("tells what %j means", async (body, words, code) => {
    aurora.interrupt.push({ path: "/oauth/token", answer: () => new Response(JSON.stringify(body), { status: 400 }) });
    await renderWith(undefined, <FirstScreen />, signIns);
    await type(ANA);
    await title("Encontramos tu correo");
    await press("Abrir la página");
    await title(words);
    if (code !== undefined) expect(screen.getByText(code)).toBeTruthy();
    // And from there it can be tried again.
    await press("Probar de nuevo");
    await title("Encontramos tu correo");
  });

  it("says so when the person closes the page, and offers it again", async () => {
    phone.person = () => Promise.resolve(undefined);
    await renderWith(undefined, <FirstScreen />, signIns);
    await type(ANA);
    await title("Encontramos tu correo");
    await press("Abrir la página");
    await waitFor(() => screen.getByText("No llegaste a entrar"));
    expect(screen.getByText(HOST)).toBeTruthy();
    phone.person = (url) => Promise.resolve(aurora.signInAt(url, ANA));
    await press("Abrir la página");
    await waitFor(() => button(PLANS), { timeout: 5000 });
  });

  it("always has a way out of a page that never came up", async () => {
    phone.person = () => new Promise(() => undefined);
    await renderWith(undefined, <FirstScreen />, signIns);
    await type(ANA);
    await title("Encontramos tu correo");
    await press("Abrir la página");
    await title("Abriendo la página");
    await waitFor(() => { expect(phone.pages).toHaveLength(1); });

    // Going back lets go of it, and the next try is a whole one.
    await press("Volver");
    await title("Agregá tu cuenta y listo");
    await press("Continuar");
    await title("Encontramos tu correo");
    await press("Abrir la página");
    await waitFor(() => { expect(phone.pages).toHaveLength(2); });

    // The same page again, and this time it comes up.
    phone.person = (url) => Promise.resolve(aurora.signInAt(url, ANA));
    await press("Abrirla otra vez");
    await waitFor(() => button(PLANS), { timeout: 5000 });
    expect(phone.pages[2]).toBe(phone.pages[1]);
  });
});

describe("a phone with little memory", () => {
  /** The system closes the app behind the page; the page answers afterwards. */
  async function closedBehindThePage(answer: (url: string) => string): Promise<void> {
    const found = await signIns.discover(ANA, new AbortController().signal);
    if (!("server" in found)) throw new Error(found.status);
    phone.person = () => new Promise(() => undefined);
    void signIns.signIn(found.server, ANA);
    await waitFor(() => { expect(phone.pages).toHaveLength(1); });
    mockAnswer = answer(phone.pages[0]!);
    signIns = new SignIns(phone);
  }

  it("goes on where it was when the page answers", async () => {
    await closedBehindThePage((url) => aurora.signInAt(url, ANA));
    await renderWith(undefined, <FirstScreen />, signIns);
    await waitFor(() => button(PLANS), { timeout: 5000 });
  });

  it("says what went wrong, also when there is other mail to show", async () => {
    await closedBehindThePage((url) => aurora.refuseAt(url, "server_error"));
    await renderWith(undefined, <FirstScreen />, signIns);
    await title("El servidor está ocupado");
  });
});

describe("an account in trouble", () => {
  const refresh = async (): Promise<void> => {
    const list = screen.getByTestId("mail-list");
    await act(async () => {
      (list.props.refreshControl as { props: { onRefresh: () => void } }).props.onRefresh();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  };

  it("asks kindly to enter again after a while without use, and goes on where it was", async () => {
    await enter();
    await lookFor("casa rivas");
    aurora.endSessions("idle_expired", false);
    await refresh();
    await title("Entrá de nuevo");
    expect(await place.read()).toContain("casa rivas");
    expect(screen.getByText(/Pasó un tiempo sin uso/)).toBeTruthy();
    expect(screen.queryByText(/ya no está en este teléfono/)).toBeNull();
    expect(screen.queryByRole("button", { name: PLANS })).toBeNull();
    expect(screen.getByText(`En ${HOST}`)).toBeTruthy();
    await press("Volver a entrar");
    await waitFor(() => button(PLANS), { timeout: 5000 });
    expect(signIns.getState().signIns).toHaveLength(1);
  });

  it("says the mail is gone only when it was told to erase, and it did", async () => {
    await enter();
    await lookFor("casa rivas");
    aurora.endSessions("user_revoked", true);
    await refresh();
    await title("Se cerró tu sesión en este teléfono");
    await waitFor(() => screen.getByText("El correo de Aurora Arquitectura ya no está en este teléfono. En tu cuenta queda todo."));
    expect(phone.held.size).toBe(0);
    await waitFor(async () => { expect(await place.read()).toBeNull(); });
  });

  it("explains a suspended mailbox, and is back when it is", async () => {
    await enter();
    aurora.blocked = "suspended";
    await refresh();
    await title("Tu casilla está suspendida");
    expect(screen.queryByRole("button", { name: "Pedir que la reactiven" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Redactar" })).toBeNull();
    aurora.blocked = undefined;
    await press("Probar de nuevo");
    await waitFor(() => button(PLANS), { timeout: 5000 });
  });

  it("reads and tidies a read-only mailbox, and writes nothing", async () => {
    const readOnly = (data: DemoServerData): DemoServerData => ({
      ...data,
      accounts: data.accounts.map((account) => ({ ...account, readOnly: true })),
    });
    start(companyMuu(0, readOnly), companyMuu(1));
    await enter();
    expect(screen.getByText("Esta casilla es solo para leer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Redactar" })).toBeNull();
    const { accounts } = signIns.getState().signIns[0]!;
    expect(accounts[0]?.readOnly).toBe(true);
  });
});

describe("the accounts on this phone", () => {
  it("removes one after asking, and says nothing is left when nothing is", async () => {
    await enter();
    await lookFor("casa rivas");
    await screen.unmount();
    signIns = new SignIns(phone);
    await renderWith(undefined, <AccountsScreen />, signIns, undefined, undefined, searches);
    // Something that was done to the mail did not leave: it is said first, as with a message.
    const undone = jest.spyOn(MailStore.prototype, "unsentOf").mockReturnValue(3);
    await waitFor(() => button(`Quitar ${ANA} de este teléfono`));
    await press(`Quitar ${ANA} de este teléfono`);
    await title("¿Quitamos esta cuenta?");
    expect(screen.getByText("Lo que hiciste con 3 mensajes todavía no está en el servidor, y se perdería.")).toBeTruthy();
    undone.mockRestore();
    expect(signIns.getState().signIns).toHaveLength(1);
    await press("Quitar");
    await waitFor(() => screen.getByText(`No queda nada de ${ANA} en este teléfono.`));
    expect(signIns.getState().signIns).toEqual([]);
    expect(phone.held.size).toBe(0);
    await waitFor(async () => { expect(await place.read()).toBeNull(); });
  });
});

it("keeps the reader working with a real account", async () => {
  await enter();
  const [account] = signIns.getState().signIns[0]!.accounts;
  await screen.unmount();
  mockParams = { account: account!.key, email: "none" };
  await renderWith(undefined, <ConversationScreen />, signIns);
  await waitFor(() => screen.getByText("Esta conversación ya no está acá"));
});
