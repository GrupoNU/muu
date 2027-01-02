import type { Email } from "@muu/core/mail/types";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import ComposeRoute from "./app/compose";
import type { LocalDraft } from "./compose/draft";
import { Writing } from "./compose/writing";
import { KEY, KeptApp } from "./test/keptApp";
import type { Message } from "./test/mailServer";
import { renderWith } from "./test/render";

/** Answering and passing on with what the phone keeps, and a server that does not answer since the app opened. */
let mockParams: Record<string, string> = {};
jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn(), dismissAll: jest.fn() }), useLocalSearchParams: () => mockParams, useIsFocused: () => true }));
const mockNetwork = { isConnected: true };
jest.mock("expo-network", () => ({ useNetworkState: () => ({ ...mockNetwork }) }));
jest.mock("./mail/MailProvider", () =>
  new Proxy({}, { get: (_none, name) => (name === "useOffline" ? () => !mockNetwork.isConnected : jest.requireActual<Record<string | symbol, unknown>>("./mail/MailProvider")[name]) }),
);
jest.mock("expo-localization", () => ({ useLocales: () => [{ languageTag: "es-AR" }], useCalendars: () => [{ uses24hourClock: true }] }));

const PART = { partId: "1", blobId: null, size: 1, name: null, type: "text/html", charset: "utf-8", disposition: null, cid: null, language: null, location: null };
const IDENTITIES = [
  { id: "i1", name: "Ana", email: "ana@example.com", textSignature: "Ana, de la obra" },
  { id: "i2", name: "Ventas", email: "sales@example.com" },
];
const FULL: Partial<Email> = {
  from: [{ name: "Bea", email: "bea@example.org" }],
  to: [{ name: null, email: "sales@example.com" }, { name: "Luis", email: "luis@example.org" }],
  cc: [{ name: null, email: "nora@example.org" }],
  messageId: ["one@example.org"],
  references: ["zero@example.org"],
  bodyValues: { "1": { value: "<p>Van las medidas</p>", isEncodingProblem: false, isTruncated: false } },
  attachments: [{ ...PART, partId: "2", blobId: "plan-blob", name: "plano.pdf", type: "application/pdf", size: 9, disposition: "attachment" }],
};

let bench: KeptApp;
let begun: jest.SpiedFunction<Writing["begin"]>;
beforeEach(() => {
  begun = jest.spyOn(Writing.prototype, "begin");
});
afterEach(async () => {
  begun.mockRestore();
  await bench.end();
});

/** The phone has it, was closed, and opens again without a connection. */
async function offlineWith(change: Partial<Email> = {}, identities: KeptApp["server"]["identities"] | null = IDENTITIES): Promise<Message> {
  bench = new KeptApp(1);
  const [message] = bench.server.live();
  bench.server.identities = identities ?? undefined;
  bench.server.texts.set(message!.blob, { ...FULL, ...change });
  await bench.withTexts();
  bench.offline();
  mockNetwork.isConnected = false;
  await bench.restart();
  return message!;
}

async function write(intent: string, { id }: Message): Promise<void> {
  mockParams = { account: KEY, email: id, intent };
  await renderWith(bench.store, <ComposeRoute />);
}
/** What the screen writes, and what it quotes. */
async function kept(): Promise<{ readonly draft: LocalDraft; readonly quote: string }> {
  await waitFor(() => { expect(screen.getByLabelText("Asunto")).toBeTruthy(); });
  const [draft, quote] = begun.mock.lastCall!;
  return { draft, quote: quote?.html ?? "" };
}

it("an answer opens whole from what the phone has: to whom, from which address, what it quotes and what it follows", async () => {
  await write("reply", await offlineWith());
  const { draft, quote } = await kept();
  expect(draft).toMatchObject({
    to: [{ email: "bea@example.org" }], cc: [], identityId: "i2", intent: "reply", subject: expect.stringMatching(/^Re: /) as string,
    inReplyTo: ["one@example.org"], references: ["zero@example.org", "one@example.org"], files: [],
  });
  expect(quote).toContain("<p>Van las medidas</p>");
  expect(screen.getByLabelText("De: sales@example.com")).toBeTruthy();
});

it("to everybody, and to where it asks to be answered, that is said", async () => {
  await write("replyAll", await offlineWith({ replyTo: [{ name: null, email: "list@example.net" }] }));
  const { draft } = await kept();
  expect([draft.to, draft.cc].map((some) => some.map(({ email }) => email))).toEqual([["list@example.net"], ["luis@example.org", "nora@example.org"]]);
  expect(draft.strangers).toEqual(["list@example.net"]);
});

it("passed on, its files are named from where they are, and the person reads that they are not here", async () => {
  await write("forward", await offlineWith());
  const { draft } = await kept();
  expect(draft.files).toMatchObject([{ name: "plano.pdf", blobId: "plan-blob" }]);
  expect(screen.getByText("Estos archivos están en el servidor, y van con el mensaje cuando haya conexión.")).toBeTruthy();
});

it("waits like any other, and leaves with everything when there is a connection", async () => {
  await write("forward", await offlineWith());
  await kept();
  await fireEvent.changeText(screen.getByLabelText("Para"), "eva@example.net, ");
  await fireEvent.press(screen.getByRole("button", { name: "Enviar" }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(bench.server.sent).toEqual([]);
  mockNetwork.isConnected = true;
  await act(async () => { await bench.online(); });
  await waitFor(() => { expect(bench.server.sent).toHaveLength(1); }, { timeout: 5000 });
  const [{ message }] = bench.server.sent as [(typeof bench.server.sent)[number]];
  expect(message).toMatchObject({ from: [{ email: "sales@example.com" }], to: [{ email: "eva@example.net" }], attachments: [{ blobId: "plan-blob", name: "plano.pdf" }] });
  expect(Object.values(message.bodyValues ?? {}).map(({ value }) => value).join()).toContain("Van las medidas");
});

describe("nothing is written from a part of it, and it is said", () => {
  const isSaid = async (): Promise<void> => {
    await waitFor(() => { expect(screen.getByText("Este teléfono no tiene el mensaje completo")).toBeTruthy(); });
    expect(begun).not.toHaveBeenCalled();
  };
  it.each(["reply", "replyAll", "forward"])("when its server cut the text (%s)", async (intent) => {
    await write(intent, await offlineWith({ bodyValues: { "1": { value: "<p>Van las", isEncodingProblem: false, isTruncated: true } } }));
    await isSaid();
  });
  it("when a piece of the text is not there", async () => {
    await write("reply", await offlineWith({ htmlBody: [PART, { ...PART, partId: "9" }] }));
    await isSaid();
  });
  it("when nobody knows whether it asks to be answered somewhere else", async () => {
    await write("reply", await offlineWith({ replyTo: undefined } as never));
    await isSaid();
  });
  it("when nobody knows whether it has files", async () => {
    await write("forward", await offlineWith({ attachments: undefined } as never));
    await isSaid();
  });
  it("when nobody knows which addresses it can be answered from", async () => {
    await write("reply", await offlineWith({}, null));
    await isSaid();
  });
  it("and it opens when there is a connection", async () => {
    const message = await offlineWith({ bodyValues: { "1": { value: "<p>Van las", isEncodingProblem: false, isTruncated: true } } });
    await write("reply", message);
    await isSaid();
    bench.server.texts.set(message.blob, FULL);
    await act(async () => { await bench.online(); });
    await act(async () => { await fireEvent.press(screen.getByRole("button", { name: "Probar de nuevo" })); });
    expect((await kept()).quote).toContain("Van las medidas");
  });
});
