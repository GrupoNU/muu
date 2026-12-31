import type { Email } from "@muu/core/mail/types";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { AppState, Dimensions, Linking } from "react-native";

import type { MailWebViewProps } from "../modules/muu-mail";
import ConversationScreen from "./app/conversation";
import SettingsScreen from "./app/settings/index";
import { arrivals } from "./compose/phoneArrivals";
import { demoConnections } from "./demo/connections";
import { DOCUMENT_POLICY } from "./reader/html/document";
import { MailStore } from "./state/mailStore";
import { MemoryFiles } from "./test/files";
import { renderWith } from "./test/render";

let mockParams: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() }),
  useLocalSearchParams: () => mockParams,
  useFocusEffect: () => undefined,
}));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
const mockNative: { view: unknown } = { view: undefined };
jest.mock("../modules/muu-mail", () => ({
  nativeMail: undefined,
  get MailWebView() {
    return mockNative.view;
  },
}));

const SIGN = "/jmap/imgproxy/sign";
const RECEIVED = [
  { name: "Received", value: "from mail.example.com by 5ff0c2a4e45b with LMTP; Thu" },
  { name: "Received", value: "from out.example.net by mail.example.com (Postcow) with ESMTPS id Q1; Thu" },
];
const DOMAIN = [...RECEIVED, { name: "Authentication-Results", value: "mail.example.com; dkim=pass; spf=pass; dmarc=pass" }, { name: "X-Rspamd-Queue-Id", value: "Q1" }];
const NOBODY = [...RECEIVED, { name: "Authentication-Results", value: "mail.example.com; dkim=none; spf=fail; dmarc=none" }];

let store: MailStore;
let files: MemoryFiles;
/** What was asked of the server: the path, and the body of a signature. */
let asked: string[];
let signed: string[];
let openURL: jest.SpyInstance;

beforeEach(() => {
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  mockNative.view = "MailWebView";
  files = new MemoryFiles();
  asked = [];
  signed = [];
  openURL = jest.spyOn(Linking, "openURL").mockReset().mockResolvedValue(undefined);
});

/** Opens one message, that arrived to the first demonstration account just now. */
async function read(change: Partial<Email> & { readonly html?: string }, prefs: Record<string, unknown> = {}): Promise<void> {
  const [first] = demoConnections(Date.now(), 0);
  const { html, ...rest } = change;
  const part = { blobId: null, size: 1, name: null, charset: "utf-8", disposition: null, cid: null, language: null, location: null };
  const email = {
    id: "new", threadId: "t-new", blobId: "b-new", mailboxIds: { inbox: true }, keywords: {}, receivedAt: new Date().toISOString(),
    from: [{ name: "Entregas Rápidas", email: "avisos@example.com" }], to: [{ name: null, email: "ana@aurora.example.com" }],
    subject: "Un correo", preview: "El comienzo", attachments: [],
    ...(html === undefined
      ? {}
      : {
          textBody: [{ ...part, partId: "1", type: "text/html" }],
          htmlBody: [{ ...part, partId: "1", type: "text/html" }],
          bodyValues: { "1": { value: html, isEncodingProblem: false, isTruncated: false } },
        }),
    ...rest,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input as string);
    asked.push(url.pathname);
    if (url.pathname === SIGN) {
      const { urls } = JSON.parse(init?.body as string) as { readonly urls: readonly string[] };
      signed.push(...urls);
      return new Response(JSON.stringify({ urls: Object.fromEntries(urls.map((one, i) => [one, `/jmap/imgproxy?u=${i}&s=x`])) }));
    }
    if (url.pathname.startsWith("/jmap/download/")) return new Response(new Uint8Array((rest.attachments ?? []).find(({ blobId }) => url.pathname.includes(`/${blobId ?? ""}/`))?.size ?? 0));
    const answer = await first!.fetchImpl(input, init);
    if (url.pathname !== "/jmap/api") return answer;
    const body = (await answer.json()) as { methodResponses: [string, { list?: unknown[]; ids?: string[] }, string][] };
    const calls = (JSON.parse(init?.body as string) as { methodCalls: [string, { ids?: string[] | null }, string][] }).methodCalls;
    for (const [at, [name, args]] of body.methodResponses.entries()) {
      if (name === "Email/get" && calls[at]?.[1].ids?.includes("new") === true) args.list = [...(args.list ?? []), email];
      if (name === "Thread/get" && calls[at]?.[1].ids?.includes("t-new") === true) args.list = [{ id: "t-new", emailIds: ["new"] }];
      if (name === "Prefs/get") args.list = (args.list ?? []).map((one) => ({ ...(one as object), ...prefs }));
    }
    return new Response(JSON.stringify(body));
  };
  store = new MailStore();
  await store.start([{ ...first!, fetchImpl }]);
  asked = [];
  mockParams = { account: store.getState().accounts[0]!.key, email: "new" };
  await renderWith(store, <ConversationScreen />, undefined, files);
  await waitFor(() => { expect(screen.getByRole("header", { name: change.subject ?? "Un correo" })).toBeTruthy(); });
}

const web = async (): Promise<MailWebViewProps> =>
  waitFor(() => screen.root!.queryAll((node) => node.type === "MailWebView")[0]!.props as unknown as MailWebViewProps);
const noWeb = (): void => {
  expect(screen.root!.queryAll((node) => node.type === "MailWebView")).toHaveLength(0);
};
const press = (name: string | RegExp): Promise<void> => Promise.resolve(fireEvent.press(screen.getByRole("button", { name })));

const PICTURES = `<p>Hola</p><img src="https://sender.example/a.png?u=ana"><img src="https://sender.example/b.png">`;

describe("a message with a design", () => {
  it("is drawn from the clean document, under its policy, with its pictures apart", async () => {
    await read({
      html: `<h1 onclick="x()">Casas</h1><script>x()</script><img src="cid:casa@x">`,
      attachments: [{ partId: "2", blobId: "b2", size: 90, name: "casa.png", type: "image/png", charset: null, disposition: "inline", cid: "casa@x", language: null, location: null }],
    });
    const { document } = await web();
    expect(document).toContain(DOCUMENT_POLICY);
    expect(document).toContain('<h1>Casas</h1><img src="https://image.invalid/0">');
    await waitFor(async () => { expect((await web()).images["0"]).toMatch(/\/casa\.png$/); });
    expect(files.paths()).toHaveLength(1);
    // It is in the message already, and not a file apart.
    expect(screen.queryByRole("button", { name: /casa\.png/ })).toBeNull();
  });

  it("is shown as text when the WebView cannot hold it", async () => {
    await read({ html: "<h1>Casas</h1><p>Con patio</p>" });
    const { onFail } = await web();
    await act(() => { onFail({ nativeEvent: { reason: "renderer" } }); });
    noWeb();
    expect(screen.getByText(/su diseño no se pudo mostrar/)).toBeTruthy();
    expect(screen.getByText(/Casas Con patio/)).toBeTruthy();
  });

  it("is shown as text on a phone without the native part", async () => {
    mockNative.view = undefined;
    await read({ html: "<p>Con patio</p>" });
    await waitFor(() => { expect(screen.getByText("Con patio")).toBeTruthy(); });
    noWeb();
  });

  it("is shown as text when it cannot be cleaned, or nothing is left of it", async () => {
    await read({ html: "<svg><text>x</text></svg>", preview: "El comienzo" });
    await waitFor(() => { expect(screen.getByText("El comienzo")).toBeTruthy(); });
    noWeb();
  });

  it("shows its quote when asked", async () => {
    await read({ html: "<div>Dale, nos vemos entonces en la obra.</div><blockquote>¿Vamos?</blockquote>" });
    expect((await web()).document).not.toContain("¿Vamos?");
    await press("Mostrar el contenido recortado");
    await waitFor(async () => { expect((await web()).document).toContain("¿Vamos?"); });
  });
});

describe("a link", () => {
  const tap = async (url: string): Promise<void> => {
    const { onLink } = await web();
    await act(() => { onLink({ nativeEvent: { url } }); });
  };

  it("opens outside, if it is a page, an address or a telephone", async () => {
    await read({ html: `<a href="https://example.com/a">a</a><a href="mailto:ana@example.com">b</a><a href="tel:0342">c</a>` });
    for (const url of ["https://example.com/a", "mailto:ana@example.com", "tel:0342"]) await tap(url);
    expect(openURL.mock.calls).toEqual([["https://example.com/a"], ["tel:0342"]]);
    // A mail is written here, with the account that reads this one.
    expect(arrivals.next()).toMatchObject({ link: "mailto:ana@example.com", account: store.getState().active });
  });

  it("opens as it was approved, and not as the WebView wrote it", async () => {
    await read({ html: `<a href="https://example.com/a">a</a>` });
    await tap("HTTPS:\\\\Example.com:443/a");
    expect(openURL.mock.calls).toEqual([["https://example.com/a"]]);
  });

  it("goes nowhere else, even if the WebView let it out", async () => {
    await read({ html: "<p>Hola</p>" });
    for (const url of ["javascript:alert(1)", "intent://x#Intent;end", "file:///data", "com.example.muu:/oauth/callback?code=1", "content://x/y"]) {
      await tap(url);
    }
    expect(openURL).not.toHaveBeenCalled();
  });

  it("that shows one place and goes to another asks first, and says which", async () => {
    await read({ html: `<a href="https://EVIL.example\\entrar">https://correo.example.com</a>` });
    await tap("https://evil.example/entrar");
    expect(openURL).not.toHaveBeenCalled();
    expect(screen.getByText("El texto dice correo.example.com, y abre evil.example.")).toBeTruthy();
    await press("Cancelar");
    expect(screen.queryByText(/El texto dice/)).toBeNull();
    expect(openURL).not.toHaveBeenCalled();
    await tap("https://evil.example/entrar");
    await press("Abrir evil.example");
    expect(openURL.mock.calls).toEqual([["https://evil.example/entrar"]]);
  });

  it("asks too when a name hides its host, or the message did not have it", async () => {
    await read({ html: `<a href="https://banco.example@evil.example/">Ver</a>` });
    await tap("https://banco.example@evil.example/");
    expect(screen.getByText("Abre evil.example.")).toBeTruthy();
    await press("Cancelar");
    await tap("https://other.example/");
    expect(screen.getByText("Abre other.example.")).toBeTruthy();
    expect(openURL).not.toHaveBeenCalled();
  });

  it("does not open from Spam, and says why", async () => {
    await read({ html: "<p>Hola</p>", mailboxIds: { junk: true } });
    await tap("https://example.com");
    expect(openURL).not.toHaveBeenCalled();
    expect(screen.getByText(/no se abren mientras el correo esté en Spam/)).toBeTruthy();
  });
});

describe("a WebView too old to draw images safely", () => {
  it("leaves the text, and says what to do", async () => {
    await read({ html: "<p>Con patio</p>" });
    const { onFail } = await web();
    await act(() => { onFail({ nativeEvent: { reason: "old" } }); });
    noWeb();
    expect(screen.getByText(/actualizá «Android System WebView»/)).toBeTruthy();
    expect(screen.getByText("Con patio")).toBeTruthy();
  });
});

describe("a message the server had to cut", () => {
  it("is drawn up to there, and says so", async () => {
    await read({
      html: "x",
      bodyValues: { "1": { value: `<p>Hola</p><p>Un corte en <a href="https://exam`, isEncodingProblem: false, isTruncated: true } },
    });
    expect((await web()).document).toContain("<p>Hola</p><p>Un corte en </p>");
    expect(screen.getByText(/muy largo y acá se ve solo el comienzo/)).toBeTruthy();
  });
});

describe("images from outside", () => {
  it("come from the proxy of the account's own server", async () => {
    await read({ html: PICTURES, headers: DOMAIN });
    await waitFor(async () => {
      expect((await web()).images).toEqual({
        "0": "https://correo.aurora.example.com/jmap/imgproxy?u=0&s=x",
        "1": "https://correo.aurora.example.com/jmap/imgproxy?u=1&s=x",
      });
    });
    const { document, proxy } = await web();
    expect(proxy).toBe("https://correo.aurora.example.com/jmap/imgproxy?");
    // Neither the sender's address nor the signed one is where the message can see it.
    expect(document).not.toMatch(/sender\.example|imgproxy/);
    expect(signed).toEqual(["https://sender.example/a.png?u=ana", "https://sender.example/b.png"]);
  });

  it("wait to be asked for, if the person prefers it", async () => {
    await read({ html: PICTURES, headers: DOMAIN }, { imagesPolicy: "ask" });
    await web();
    expect(screen.getByText("2 imágenes en espera")).toBeTruthy();
    expect(asked).not.toContain(SIGN);
    await press("Mostrar imágenes");
    await waitFor(() => { expect(asked).toContain(SIGN); });
    await waitFor(() => { expect(screen.queryByText("2 imágenes en espera")).toBeNull(); });
  });

  it.each([
    ["in Spam", { mailboxIds: { junk: true } }],
    ["that the server took for spam", { "muu:suspicious": true }],
  ])("cannot be asked for %s", async (_where, change) => {
    await read({ html: PICTURES, ...change });
    await web();
    expect(screen.getByText("2 imágenes en espera")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Mostrar imágenes" })).toBeNull();
    expect(asked).not.toContain(SIGN);
  });
});

describe("a sender nobody could check", () => {
  it("is said, and its images wait whatever the preference is", async () => {
    await read({ html: PICTURES, headers: NOBODY });
    await web();
    expect(screen.getByText("No pudimos comprobar quién lo manda")).toBeTruthy();
    expect(screen.getByText("?")).toBeTruthy();
    expect(screen.getByText("avisos@example.com")).toBeTruthy();
    expect(asked).not.toContain(SIGN);
    await press("Mostrar imágenes");
    await waitFor(() => { expect(asked).toContain(SIGN); });
  });

  it.each([
    ["that its own domain confirms", DOMAIN, true],
    ["that some other domain signed", [...RECEIVED, { name: "Authentication-Results", value: "mail.example.com; dkim=pass; spf=pass; dmarc=none" }, { name: "X-Rspamd-Queue-Id", value: "Q1" }], false],
    ["from inside", [], false],
  ])("is not said of one %s", async (_which, headers, shown) => {
    await read({ html: PICTURES, headers });
    await web();
    await waitFor(() => { expect(asked.includes(SIGN)).toBe(shown); });
    expect(screen.queryByText("2 imágenes en espera") !== null).toBe(!shown);
    expect(screen.queryByText("No pudimos comprobar quién lo manda")).toBeNull();
    expect(screen.queryByText("?")).toBeNull();
  });
});

describe("an attachment", () => {
  const file = (name: string, type = "application/pdf") => ({
    partId: "2", blobId: "b2", size: 90_000, name, type, charset: null, disposition: "attachment", cid: null, language: null, location: null,
  });
  const downloads = (): string[] => asked.filter((path) => path.startsWith("/jmap/download/"));

  it("is downloaded when somebody asks, and opened by the system", async () => {
    await read({ html: "<p>x</p>", attachments: [file("planta-v3.pdf")] });
    expect(downloads()).toEqual([]);
    await press(/^planta-v3\.pdf, /);
    await waitFor(() => { expect(files.opened).toHaveLength(1); });
    expect(files.opened[0]).toMatch(/\/planta-v3\.pdf$/);
    await press("Compartir planta-v3.pdf");
    await waitFor(() => { expect(files.shared).toEqual(files.opened); });
    // It was already here.
    expect(downloads()).toHaveLength(1);
  });

  it("that runs or installs something is not even downloaded", async () => {
    await read({ html: "<p>x</p>", attachments: [file("factura.pdf.apk")] });
    await press(/^factura\.pdf\.apk/);
    expect(screen.getByText("Por seguridad, acá no se abren archivos .apk")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Compartir/ })).toBeNull();
    expect(downloads()).toEqual([]);
  });

  it.each([
    ["factura.html", "text/html"],
    ["logo.svg", "image/svg+xml"],
    ["factura", "application/xhtml+xml"],
  ])("%s is shared and never opened", async (name, type) => {
    await read({ html: "<p>x</p>", attachments: [file(name, type)] });
    await press(new RegExp(`^${name}, `));
    expect(screen.getByText(/puede traer un programa o una página falsa/)).toBeTruthy();
    expect(downloads()).toEqual([]);
    await press(`Compartir ${name}`);
    await waitFor(() => { expect(files.shared).toHaveLength(1); });
    expect(files.opened).toEqual([]);
  });

  it("that no app opens is still said, by its name", async () => {
    await read({ html: "<p>x</p>", attachments: [file("planos.dwg", "application/acad")] });
    jest.spyOn(files, "open").mockRejectedValue(Object.assign(new Error("none"), { code: "ERR_NO_APP" }));
    await press(/^planos\.dwg/);
    await waitFor(() => { expect(screen.getByText(/Ninguna app de este teléfono abre «planos\.dwg»/)).toBeTruthy(); });
  });
});

describe("the preference", () => {
  it("is chosen in the settings, and kept by the server", async () => {
    await read({ html: "<p>x</p>" });
    await screen.unmount();
    await renderWith(store, <SettingsScreen />, undefined, files);
    // Each row that does nothing yet says so itself, to a screen reader too, and shows no value it does not have.
    for (const name of ["Avisos", "Correo sin conexión", "Tus dispositivos", "Agrupar respuestas"]) {
      expect(screen.getByLabelText(`${name}, Todavía no disponible`)).toBeTruthy();
    }
    expect(screen.getAllByText("Todavía no disponible")).toHaveLength(4);
    await press(/^Mostrar imágenes/);
    await fireEvent.press(screen.getByRole("radio", { name: "Preguntar antes" }));
    await waitFor(() => { expect(store.getState().mail[store.getState().active!]?.imagesPolicy).toBe("ask"); });
  });

  it("says what each gesture does, and lets it do another thing", async () => {
    await read({ html: "<p>x</p>" });
    await screen.unmount();
    await renderWith(store, <SettingsScreen />, undefined, files);
    await press(/^Al quitar correos/);
    await fireEvent.press(screen.getByRole("radio", { name: "Borrar" }));
    await press(/^Deslizar a la izquierda/);
    // Nobody chose for this one, and it follows the other.
    expect(screen.getByRole("radio", { name: "Borrar" }).props.accessibilityState).toEqual({ checked: true });
    await fireEvent.press(screen.getByRole("radio", { name: "Leído o no leído" }));
    expect(screen.getByRole("button", { name: /^Deslizar a la derecha.*Borrar/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Deslizar a la izquierda.*Leído o no leído/ })).toBeTruthy();
    await press(/^Después de archivar o borrar/);
    await fireEvent.press(screen.getByRole("radio", { name: "Mensaje más viejo" }));
    await waitFor(() => { expect(store.getState().mail[store.getState().active!]?.autoAdvance).toBe("older"); });
  });
});

describe("what is in clear on the disk", () => {
  const picture = { partId: "2", blobId: "b2", size: 90, name: "casa.png", type: "image/png", charset: null, disposition: "inline", cid: "casa@x", language: null, location: null };
  const plan = { ...picture, partId: "3", blobId: "b3", name: "planta.pdf", type: "application/pdf", disposition: "attachment", cid: null };
  const DATA = "data:image/png;base64,iVBORw0KGgo=";

  it("goes when the conversation is left, but what another app has", async () => {
    await read({ html: `<img src="cid:casa@x"><img src="${DATA}">`, attachments: [picture, plan] });
    await waitFor(async () => { expect((await web()).images).toMatchObject({ "0": expect.stringMatching(/casa/), "1": expect.stringMatching(/data/) }); });
    await press(/^planta\.pdf, /);
    await waitFor(() => { expect(files.opened).toHaveLength(1); });
    expect(files.paths()).toHaveLength(3);
    await screen.unmount();
    await waitFor(() => { expect(files.paths()).toEqual(files.opened); });
  });

  it("is cleaned when the app goes behind, and when it comes back", async () => {
    const heard: ((state: string) => void)[] = [];
    const listen = jest.spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
      heard.push(listener as never);
      return { remove: () => undefined };
    });
    await read({ html: "<p>x</p>" });
    files.cleaned.length = 0;
    await act(() => { for (const tell of heard) tell("inactive"); });
    expect(files.cleaned).toEqual([]);
    await act(() => { for (const tell of heard) tell("background"); });
    expect(files.cleaned).toEqual([3_600_000]);
    listen.mockRestore();
  });
});
