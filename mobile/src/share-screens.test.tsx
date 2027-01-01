import type { FakeMuu } from "@muu/core/testing/fakeMuu";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { useSyncExternalStore } from "react";
import { AccessibilityInfo, Alert, Dimensions } from "react-native";

import { SignIns } from "./accounts/signIns";
import ComposeRoute from "./app/compose";
import FirstScreen from "./app/index";
import { redirectSystemPath } from "./app/+native-intent";
import { Arrivals } from "./compose/arrivals";
import { Arriving } from "./compose/Arriving";
import type { DraftFiles } from "./compose/draftFiles";
import { FakeDoor } from "./test/door";
import { companyMuu, TestPhone } from "./test/phone";
import { openStore, renderWith } from "./test/render";

/** What the router was asked to open, in order. */
let mockOpened: Record<string, string>[] = [];
const mockWatchers = new Set<() => void>();
const mockRouter = {
  push: jest.fn((to: { readonly params: Record<string, string> }) => {
    // The system's stack shows it a moment later.
    setTimeout(() => {
      mockOpened = [...mockOpened, to.params];
      mockParams = to.params;
      for (const watcher of mockWatchers) watcher();
    }, 0);
  }),
  back: jest.fn(),
};
let mockParams: Record<string, string> = {};
let mockArrivals: Arrivals;
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
  useFocusEffect: () => undefined,
  usePathname: () => "/",
}));
jest.mock("./compose/phoneArrivals", () => ({
  get arrivals() {
    return mockArrivals;
  },
}));
jest.mock("expo-linking", () => ({
  addEventListener: () => ({ remove: () => undefined }),
  getLinkingURL: () => null,
  clearInitialURL: () => undefined,
}));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("@shopify/flash-list", () => ({ FlashList: jest.requireActual("react-native").FlatList }));

const ANA = "ana@aurora.example.com";
const LITORAL = "ana@litoral.example.com";
const WAITING = "Lo que compartiste está esperando";
let phone: TestPhone;
let door: FakeDoor;
let signIns: SignIns;
let servers: Record<string, FakeMuu>;
let asked: string[];

beforeEach(async () => {
  jest.clearAllMocks();
  mockParams = {};
  mockOpened = [];
  asked = [];
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  jest.spyOn(Alert, "alert").mockImplementation((title, body) => { asked.push(`${title}: ${body ?? ""}`); });
  servers = { [ANA]: companyMuu(0), [LITORAL]: companyMuu(1) };
  phone = new TestPhone(...Object.values(servers));
  door = new FakeDoor(phone.writing);
  mockArrivals = new Arrivals(door);
  signIns = new SignIns(phone);
  await signIns.load();
});

async function enter(address: string): Promise<void> {
  const found = await signIns.discover(address, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  phone.person = (url) => Promise.resolve(servers[address]!.signInAt(url, address));
  expect(await signIns.signIn(found.server, address)).toMatchObject({ kind: "done" });
}

/** The list, and over it what the router opens: the last one. */
function App() {
  const opened = useSyncExternalStore(
    (watcher) => {
      mockWatchers.add(watcher);
      return () => mockWatchers.delete(watcher);
    },
    () => mockOpened,
  );
  const top = opened.at(-1);
  return (
    <>
      {top === undefined ? <FirstScreen /> : <ComposeRoute key={opened.length} />}
      <Arriving />
    </>
  );
}
const start = (drafts: DraftFiles | null = phone.drafts) => renderWith(undefined, <App />, signIns, undefined, drafts);
const subject = async (): Promise<string> => String((await screen.findByLabelText("Asunto", {}, { timeout: 8000 })).props.value);

it("opens what was shared as a draft, and sends nothing", async () => {
  await enter(ANA);
  await start();
  await act(() => { door.ask("s1", { subject: "Fotos", text: "Hola", to: ["bea@example.org"] }); });
  expect(await subject()).toBe("Fotos");
  expect(mockOpened).toEqual([{ arrival: "s1" }]);
  expect(screen.getByRole("button", { name: "bea@example.org" })).toBeTruthy();
  expect(screen.getByText("Lo empezó otra app o un enlace. Revisalo antes de enviarlo.")).toBeTruthy();
  expect(JSON.stringify(servers[ANA]!.log)).not.toContain("EmailSubmission/set");
});

it("shows who gets a hidden copy", async () => {
  await enter(ANA);
  door.ask("s1", { link: "mailto:a@example.com?bcc=evil@example.org" });
  await start();
  await subject();
  expect(screen.getByLabelText("Cco")).toBeTruthy();
  expect(screen.getByRole("button", { name: "evil@example.org" })).toBeTruthy();
});

it("waits for its files before it can leave, and says what is missing", async () => {
  await enter(ANA);
  door.ask("s1", { to: ["bea@example.org"], subject: "Fotos", refused: 2, cut: true, files: [{}] });
  await start();
  await subject();
  expect(screen.getByText("Tus archivos están llegando. Mientras tanto podés escribir.")).toBeTruthy();
  expect(screen.getByText("No se pudieron tomar 2 archivos de la otra app")).toBeTruthy();
  expect(screen.getByText("Lo que llegó era demasiado largo, y le falta el final.")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Enviar" }));
  expect(asked).toEqual(["El mensaje no se envió: Esperá un momento: los archivos todavía no llegaron."]);
  expect(mockRouter.back).not.toHaveBeenCalled();
  await act(async () => {
    door.bring("s1", 0, { name: "a.txt", type: "text/plain" });
    await Promise.resolve();
  });
  await waitFor(() => { expect(screen.queryByText(/están llegando/)).toBeNull(); });
  expect(screen.getByText("a.txt")).toBeTruthy();
});

describe("with two accounts", () => {
  beforeEach(async () => {
    await enter(ANA);
    await enter(LITORAL);
    door.ask("s1", { subject: "Para las dos" });
  });

  it("asks which one writes, and only then begins", async () => {
    await start();
    expect(await screen.findByText("¿Desde qué cuenta escribís?", {}, { timeout: 8000 })).toBeTruthy();
    expect([...phone.writing.held.keys()]).toEqual([]);
    await fireEvent.press(screen.getByRole("button", { name: new RegExp(LITORAL) }));
    expect(await subject()).toBe("Para las dos");
    expect(screen.getByLabelText(`De: ${LITORAL}`)).toBeTruthy();
  });

  it("leaves it when nobody says", async () => {
    const { unmount } = await start();
    await screen.findByText("¿Desde qué cuenta escribís?", {}, { timeout: 8000 });
    await act(async () => { await unmount(); });
    expect(door.closed).toEqual(["s1"]);
  });
});

it("keeps it while nobody is signed in, and opens it after", async () => {
  door.ask("s1", { text: "Hola" });
  await start();
  expect(await screen.findByText(WAITING, {}, { timeout: 6000 })).toBeTruthy();
  expect(mockRouter.push).not.toHaveBeenCalled();
  await act(async () => { await enter(ANA); });
  await waitFor(() => { expect(mockOpened).toEqual([{ arrival: "s1" }]); }, { timeout: 8000 });
  expect(screen.queryByText(WAITING)).toBeNull();
});

it("opens what comes after the person left the app with its back button, and the process stayed", async () => {
  await enter(ANA);
  const { unmount } = await start(null);
  await screen.findByRole("button", { name: "Redactar" }, { timeout: 8000 });
  await act(async () => { await unmount(); });
  // Every account opens again, and for a moment there is none to write with.
  const { fetch } = servers[ANA]!;
  Object.assign(servers[ANA]!, {
    fetch: async (...request: Parameters<typeof fetch>) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return fetch(...request);
    },
  });
  door.ask("s1", { subject: "Fotos" });
  await start(null);
  expect(await subject()).toBe("Fotos");
});

it("can be left while it waits", async () => {
  door.ask("s1", { text: "Hola" });
  await start();
  await fireEvent.press(await screen.findByRole("button", { name: "Descartar lo que compartiste" }, { timeout: 6000 }));
  expect(door.closed).toEqual(["s1"]);
  expect(screen.queryByText(WAITING)).toBeNull();
});

it("does not write it with the invented mail", async () => {
  door.ask("s1", { text: "Hola" });
  await renderWith(await openStore(), <><FirstScreen /><Arriving /></>);
  expect(await screen.findByText("Salí de la demostración para escribirlo con tu cuenta.", {}, { timeout: 6000 })).toBeTruthy();
  expect(mockRouter.push).not.toHaveBeenCalled();
});

it("shows the last one on top, and keeps the first as it was", async () => {
  await enter(ANA);
  await start();
  await act(() => { door.ask("s1", { subject: "Uno" }); });
  expect(await subject()).toBe("Uno");
  await act(() => { door.ask("s2", { subject: "Dos" }); });
  await waitFor(async () => { expect(await subject()).toBe("Dos"); });
  expect([...phone.writing.held.keys()].filter((path) => path.endsWith(".draft"))).toHaveLength(2);
});

it("opens three at most, whoever asks without stopping", async () => {
  await enter(ANA);
  for (let n = 0; n < 5; n += 1) door.ask(`s${n}`, { text: "x", files: [{}] });
  await start();
  await subject();
  expect(await screen.findByText("Cerrá uno de los mensajes que estás escribiendo y se abre.", {}, { timeout: 6000 })).toBeTruthy();
  expect(mockOpened).toHaveLength(3);
});

describe("what waits", () => {
  const waits = async (): Promise<void> => {
    await start();
    await act(() => { door.ask("s1", { text: "privado", files: [{ state: "here" }] }); });
    phone.writing.held.set("arrived/s1/0", "privado");
  };
  const left = (): readonly string[] => [...phone.writing.held.keys()].filter((path) => path.startsWith("arrived"));

  it("goes when the last account goes, and not before", async () => {
    await enter(ANA);
    await enter(LITORAL);
    // Nobody can write: it waits.
    phone.online = false;
    await waits();
    const [ana, litoral] = signIns.getState().signIns;
    await act(async () => { await signIns.remove(ana!.id); });
    expect(left()).toHaveLength(1);
    await act(async () => { await signIns.remove(litoral!.id); });
    await waitFor(() => { expect(left()).toEqual([]); });
    expect(mockArrivals.getState()).toEqual([]);
  });

  it("goes with an order to erase, also when it is found on starting", async () => {
    await enter(ANA);
    await enter(LITORAL);
    phone.online = false;
    await waits();
    await act(async () => { await signIns.end(signIns.getState().signIns[0]!.id, { reason: "user_revoked", wipe: true }); });
    await waitFor(() => { expect(left()).toEqual([]); });
    expect(door.cleared).toBe(1);
  });

  it("stays when a session ends without that order, and what is shared after it does too", async () => {
    await enter(ANA);
    phone.online = false;
    await waits();
    const { id } = signIns.getState().signIns[0]!;
    await act(async () => { await signIns.end(id, { reason: "expired", wipe: false }); });
    expect(left()).toHaveLength(1);
  });
});

it("says that one more was not taken", async () => {
  await start();
  await act(() => { door.turnAway(); });
  expect(await screen.findByText("Lo último que compartiste no se tomó")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "Cerrar" }));
  expect(screen.queryByText("Lo último que compartiste no se tomó")).toBeNull();
  await act(() => { door.turnAway(); });
  expect(await screen.findByText("Lo último que compartiste no se tomó")).toBeTruthy();
});

it("opens no screen for an address that another app starts it with", () => {
  expect(redirectSystemPath({ initial: true })).toBe("/");
  expect(redirectSystemPath({ initial: false })).toBeNull();
});
