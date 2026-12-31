import { ApiError } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import type { EmailBodyPart } from "@muu/core/mail/types";
import { ATTACK_CORPUS } from "@muu/core/testing/htmlCorpus";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dimensions } from "react-native";

import type { MailWebViewProps } from "../modules/muu-mail";
import ConversationScreen from "./app/conversation";
import { accountKey, type Account } from "./state/accounts";
import { KeptMails } from "./state/keptMail";
import { MailStore } from "./state/mailStore";
import { openDatabase, type Connection } from "./store/db";
import { nodeDriver } from "./test/database";
import { MemoryFiles } from "./test/files";
import { MailServer, type Message } from "./test/mailServer";
import { renderWith } from "./test/render";
import { DiskSealed } from "./test/sealed";
import type { Reading } from "./state/reading";
import type { MailSource } from "./state/source";
import type { MailSync } from "./store/sync";

/** The reader over what the phone keeps, with a server that can stop answering. */
let mockParams: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn(), dismissAll: jest.fn() }),
  useLocalSearchParams: () => mockParams,
}));
const mockNetwork = { isConnected: true };
jest.mock("expo-network", () => ({ useNetworkState: () => ({ ...mockNetwork }) }));
// The real one says that the demonstration, which is what a test without sign-ins is, has a connection.
jest.mock("./mail/MailProvider", () =>
  // Asked for each time: some of what it brings asks for it while it is being made.
  new Proxy({}, { get: (_none, name) => (name === "useOffline" ? () => !mockNetwork.isConnected : jest.requireActual<Record<string | symbol, unknown>>("./mail/MailProvider")[name]) }),
);
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("../modules/muu-mail", () => ({ nativeMail: undefined, MailWebView: "MailWebView" }));

const DAY = 86_400;
const ref = { server: "https://mail.example.com", signInId: "s1", accountId: "a1" };
const KEY = accountKey(ref);
const ACCOUNT = { key: KEY, ref, address: "ana@example.com", name: "Example", readOnly: false, ownAddresses: ["ana@example.com"], brand: {} } as unknown as Account;

let folder: string;
let connection: Connection;
let server: MailServer;
let inbox: string;
let isDown: boolean;
let kept: { readonly sync: MailSync; readonly reading: Reading };
let store: MailStore;
let files: MemoryFiles;
let downloads: number;
let signed: string[];

beforeEach(async () => {
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  mockNetwork.isConnected = true;
  folder = mkdtempSync(join(tmpdir(), "muu-reader-"));
  connection = await openDatabase(nodeDriver(), { folder, key: "ab".repeat(32), kind: "mail" });
  server = new MailServer();
  inbox = server.folder("Inbox", "inbox");
  isDown = false;
  downloads = 0;
  signed = [];
  files = new MemoryFiles();
  const reach = <T,>(work: () => Promise<T>): Promise<T> => (isDown ? Promise.reject(new ApiError("network", "offline")) : work());
  const client = {
    currentSession: await server.session(),
    call: (calls: never, _using: never, signal = new AbortController().signal) => reach(() => server.call(calls, signal)),
    fetchSession: () => reach(() => server.session()),
    download: () => reach(() => { downloads += 1; return Promise.resolve(new Response("nine byte")); }),
    signImageProxyUrls: (urls: string[]) => reach(() => { signed.push(...urls); return Promise.resolve({}); }),
  } as unknown as JmapClient;
  const account = { folder, files: "11".repeat(32) } as never;
  let names = 0;
  const mails = new KeptMails({
    // Nothing is done here to the mail.
    keeper: { open: () => Promise.reject(new Error("There is none")), isWritten: () => Promise.resolve(false), openMail: () => Promise.resolve({ account, writer: connection, reader: connection }), eraseMail: () => Promise.resolve(), refillMail: () => Promise.resolve(), closeMail: () => Promise.resolve(), keepAgain: () => Promise.resolve(), damages: () => [], watchCopies: () => undefined },
    sealed: { files: new DiskSealed(), random: () => `f${(names += 1)}` },
  });
  store = new MailStore(undefined, mails);
  // Its server did not answer since the app started: only the phone knows it.
  await store.start([{ signIn: { id: "s1", server: ref.server, status: "active" }, known: [ACCOUNT], fetchImpl: () => Promise.reject(new TypeError("offline")) }]);
  // As when it had answered: its store would do it then.
  mails.keep({ account: ACCOUNT, client, source: {} as MailSource, known: () => ({ mailboxes: [], snoozed: undefined, snoozedName: undefined, hours: {}, muted: [] }) });
  const { sync } = (mails as unknown as { all: Map<string, { sync: MailSync }> }).all.get(KEY)!;
  kept = { sync, reading: mails.reading(KEY)! };
});
afterEach(async () => {
  store.close();
  kept.sync.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await connection.close();
  rmSync(folder, { recursive: true, force: true });
});

const now = (): number => Math.floor(Date.now() / 1000);
async function sync(): Promise<void> {
  kept.sync.setFront(true);
  await kept.sync.hear();
  const running = (): boolean => (kept.sync as unknown as { running: boolean }).running;
  while (running()) await new Promise((resolve) => setImmediate(resolve));
}
async function goDown(): Promise<void> {
  isDown = true;
  mockNetwork.isConnected = false;
  await sync();
}
const saying = (html: string, second = now() - DAY, target = inbox): Message => {
  const message = server.add(target, second);
  server.texts.set(message.blob, { bodyValues: { "1": { value: html, isEncodingProblem: false, isTruncated: false } }, attachments: [] });
  return message;
};
async function open({ id, blob }: Message): Promise<void> {
  mockParams = { account: KEY, email: id };
  await renderWith(store, <ConversationScreen />, undefined, files);
  await waitFor(() => { expect(screen.getByRole("header", { name: `About ${blob}` })).toBeTruthy(); });
}
const web = async (): Promise<MailWebViewProps> =>
  waitFor(() => screen.root!.queryAll((node) => node.type === "MailWebView")[0]!.props as unknown as MailWebViewProps);

it("without a connection, a message of the phone is read whole, and it is cleaned as if it had just arrived", async () => {
  const message = saying(`<h1 onclick="x()">Casas</h1><script>x()</script><img src="https://sender.example/a.png">`);
  await sync();
  // As the server gave it: an old rule of ours is never on the disk.
  expect(String((await connection.all("SELECT data FROM body"))[0]?.data)).toContain("onclick");
  await goDown();
  await open(message);
  const { document } = await web();
  expect(document).toContain("<h1>Casas</h1>");
  expect(document).not.toMatch(/onclick|<script|sender\.example/);
  expect(signed).toEqual([]);
  await act(async () => { await fireEvent.press(screen.getByRole("button", { name: "Mostrar imágenes" })); });
  await waitFor(() => { expect(screen.getByText("Las imágenes de este correo necesitan conexión.")).toBeTruthy(); });
});

it("no attack of the corpus comes out of the store as it went in", async () => {
  const all = ATTACK_CORPUS.map((attack, n) => ({ attack, message: saying(`<p>${n}</p>${attack.html}`, now() - n - 1) }));
  await sync();
  await goDown();
  const { texts } = await kept.reading.read(await Promise.all(all.map(async ({ message }) => (await kept.reading.conversation(message.id))![0]!)));
  expect(texts.size).toBe(all.length);
  // One by one would be slow, and all of them are drawn by the same code: a handful goes through the screen.
  for (const { attack, message } of all.filter((_one, n) => n % 12 === 0)) {
    await open(message);
    const { document } = await web();
    const body = document.slice(document.indexOf("<body>"));
    for (const needle of attack.mustNotContain ?? []) expect(body.toLowerCase()).not.toContain(needle.toLowerCase());
    for (const pattern of attack.mustNotMatch ?? []) expect(body).not.toMatch(pattern);
    await act(() => { void screen.unmount(); });
  }
}, 60_000);

it("one that is not on the phone says so, is not marked as read, and comes when there is a connection", async () => {
  const old = saying("<p>De hace mucho</p>", now() - 300 * DAY);
  await sync();
  await goDown();
  const mark = jest.spyOn(store, "markRead");
  const marked = (): string[] => mark.mock.calls.flatMap(([, emails]) => emails.map(({ id }) => id));
  await open(old);
  expect(marked()).toEqual([]);
  expect(screen.getByText("El texto de este correo no está en este teléfono")).toBeTruthy();
  expect(screen.queryByText(/no tiene contenido/)).toBeNull();
  isDown = false;
  await act(async () => { await fireEvent.press(screen.getByRole("button", { name: "Probar de nuevo" })); });
  expect((await web()).document).toContain("De hace mucho");
  expect(screen.queryByText("El texto de este correo no está en este teléfono")).toBeNull();
  await waitFor(() => { expect(marked()).toEqual([old.id]); });
});

it("what is missing comes by itself when the connection is back", async () => {
  const old = saying("<p>De hace mucho</p>", now() - 300 * DAY);
  await sync();
  await goDown();
  await open(old);
  isDown = false;
  mockNetwork.isConnected = true;
  // Anything that draws the screen again, as the real answer of the phone does.
  await act(async () => { await fireEvent.press(screen.getAllByRole("button", { name: "Más acciones" })[0]!); });
  expect((await web()).document).toContain("De hace mucho");
});

it("a conversation that is not here says why", async () => {
  await sync();
  await goDown();
  mockParams = { account: KEY, email: "m99" };
  await renderWith(store, <ConversationScreen />, undefined, files);
  await waitFor(() => { expect(screen.getByText(/no está en este teléfono, y no hay conexión/)).toBeTruthy(); });
});

it("a file that was opened opens again without a connection, and is sealed on the disk; another one says why not", async () => {
  const part = (n: number, name: string): EmailBodyPart => ({ partId: `${n}`, blobId: `p${n}`, size: 9, name, type: "application/pdf", charset: null, disposition: "attachment", cid: null, language: null, location: null });
  const message = saying("<p>Van los planos</p>");
  server.texts.set(message.blob, { ...server.texts.get(message.blob), attachments: [part(2, "uno.pdf"), part(3, "dos.pdf")] });
  await sync();
  mockNetwork.isConnected = true;
  // The server answered, and there is somebody to ask.
  jest.spyOn(store, "client").mockReturnValue((kept.reading as unknown as { options: { client: JmapClient } }).options.client);
  await open(message);
  await act(async () => { await fireEvent.press(screen.getByRole("button", { name: /^uno\.pdf, / })); });
  await waitFor(() => { expect(files.opened).toHaveLength(1); });
  const sealed = readdirSync(join(folder, "files"));
  expect(sealed).toHaveLength(1);
  expect(readFileSync(join(folder, "files", sealed[0]!)).includes("nine")).toBe(false);
  // An hour later, and what was in clear is gone.
  await files.clean(0);
  isDown = true;
  await act(async () => { await fireEvent.press(screen.getByRole("button", { name: /^uno\.pdf, / })); });
  await waitFor(() => { expect(files.opened).toHaveLength(2); });
  expect(files.text(files.opened[1]!)).toBe("nine byte");
  expect(downloads).toBe(1);
  await act(async () => { await fireEvent.press(screen.getByRole("button", { name: /^dos\.pdf, / })); });
  await waitFor(() => { expect(screen.getByText("«dos.pdf» no está en este teléfono, y no hay conexión para descargarlo")).toBeTruthy(); });
});

it("in Spam the links are off also before any server answers", async () => {
  const spam = server.folder("Spam", "junk");
  const message = saying(`<a href="https://evil.example/">Tocá</a>`, now() - DAY, spam);
  await sync();
  await open(message);
  const { onLink } = await web();
  await act(() => { onLink({ nativeEvent: { url: "https://evil.example/" } }); });
  expect(screen.getByText(/no se abren mientras el correo esté en Spam/)).toBeTruthy();
  expect(await connection.all("SELECT blob FROM body")).toEqual([]);
});

it("a session that ended shows nothing of what is on the phone", async () => {
  const message = saying("<p>Hola</p>");
  await sync();
  store.setTrouble("s1", { kind: "ended" } as never);
  expect(store.reading(KEY)).toBeUndefined();
  mockParams = { account: KEY, email: message.id };
  await renderWith(store, <ConversationScreen />, undefined, files);
  await waitFor(() => { expect(screen.getByText("Esta conversación ya no está acá")).toBeTruthy(); });
  store.drop("s1");
  expect(store.reading(KEY)).toBeUndefined();
});

it("a session that ends with the conversation open takes its text and its files off the screen", async () => {
  const message = saying(`<p>Van los planos</p><img src="data:image/png;base64,iVBORw0KGgo=">`);
  server.texts.set(message.blob, { ...server.texts.get(message.blob), attachments: [{ partId: "2", blobId: "p2", size: 9, name: "uno.pdf", type: "application/pdf", charset: null, disposition: "attachment", cid: null, language: null, location: null }] });
  await sync();
  // Its server answered since the app started, so the account goes on being known after its session ends.
  jest.spyOn(store, "account").mockReturnValue(ACCOUNT);
  await open(message);
  await web();
  await waitFor(() => { expect(files.paths()).toHaveLength(1); });
  // A server that cannot be reached takes nothing away.
  await act(() => { store.setTrouble("s1", { kind: "unreachable", error: "network" }); });
  expect(screen.getByRole("button", { name: /^uno\.pdf, / })).toBeTruthy();
  await act(() => { store.setTrouble("s1", { kind: "ended" } as never); });
  expect(screen.queryByRole("button", { name: /uno\.pdf/ })).toBeNull();
  expect(screen.root!.queryAll((node) => node.type === "MailWebView")).toHaveLength(0);
  expect(screen.queryByRole("header", { name: `About ${message.blob}` })).toBeNull();
  await waitFor(() => { expect(files.paths()).toEqual([]); });
});

it("a message that is open is read again when the server cleans in another way", async () => {
  const message = server.add(inbox, now() - DAY);
  await sync();
  await open(message);
  expect((await web()).document).toContain("by 1<");
  server.policy = "2";
  await act(async () => { await sync(); });
  await waitFor(async () => { expect((await web()).document).toContain("by 2<"); });
});
