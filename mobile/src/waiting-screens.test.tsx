import { fireEvent, render, screen } from "@testing-library/react-native";
import { Alert, type AlertButton } from "react-native";

import { MailProvider } from "./mail/MailProvider";
import { WaitingBanner } from "./mail/WaitingBanner";
import type { AccountKey } from "./state/accounts";
import { MailStore, type MailState } from "./state/mailStore";
import { MemoryFiles } from "./test/files";

jest.mock("expo-linking", () => ({ addEventListener: () => ({ remove: () => undefined }), getLinkingURL: () => null, clearInitialURL: () => undefined }));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({ useLocales: () => [{ languageTag: "es-AR" }], useCalendars: () => [{ uses24hourClock: true }] }));

const [ANA, EVA] = ["ana", "eva"] as AccountKey[] as [AccountKey, AccountKey];

const CALM: MailState["waiting"][AccountKey] = { waiting: 0, unsent: 0, trouble: undefined, held: undefined, wrong: [] };

const show = async (waiting: MailState["waiting"], account?: AccountKey): Promise<MailStore> => {
  const store = new MailStore();
  (store as unknown as { patch: (change: Partial<MailState>) => void }).patch({ waiting });
  await render(
    <MailProvider files={new MemoryFiles()} store={store}>
      <WaitingBanner account={account} />
    </MailProvider>,
  );
  return store;
};

it("says how much is not on the server yet, of the account on the screen or of all of them", async () => {
  const waiting: MailState["waiting"] = { [ANA]: { ...CALM, waiting: 1, trouble: "network" }, [EVA]: { ...CALM, waiting: 2, trouble: "network" } };
  await show(waiting, ANA);
  expect(screen.getByText("Lo que hiciste con 1 mensaje todavía no está en el servidor")).toBeTruthy();
  expect(screen.getByText("Sale solo cuando vuelva la conexión.")).toBeTruthy();
  await show(waiting);
  expect(screen.getByText("Lo que hiciste con 3 mensajes todavía no está en el servidor")).toBeTruthy();
});

it("asks before sending what is old, and does what the person says", async () => {
  const ask = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  const store = await show({ [ANA]: { ...CALM, held: { messages: 12, since: Date.parse("2026-11-20T12:00:00Z") } } }, ANA);
  const settle = jest.spyOn(store, "settleHeld").mockResolvedValue();
  await fireEvent.press(screen.getByRole("button", { name: /Lo que hiciste con 12 mensajes desde el 20 de noviembre no se envió/ }));
  const buttons = ask.mock.calls[0]?.[2] as AlertButton[];
  expect(settle).not.toHaveBeenCalled();
  buttons.at(-1)?.onPress?.();
  buttons.at(-2)?.onPress?.();
  expect(settle.mock.calls).toEqual([[ANA, true], [ANA, false]]);
});

it("says what did not go well until the person saw it, and all of it", async () => {
  const wrong = [{ kind: "refused", undoing: false, messages: 2, at: Date.parse("2026-11-20T12:00:00Z") }, { kind: "folderGone", undoing: false, messages: 1, at: Date.parse("2026-11-21T12:00:00Z") }] as const;
  const store = await show({ [ANA]: { ...CALM, wrong } }, ANA);
  expect(screen.getByText(/^El servidor no aceptó lo que hiciste el 20 de noviembre con 2 mensajes/)).toBeTruthy();
  const saw = jest.spyOn(store, "saw").mockResolvedValue();
  await fireEvent.press(screen.getByRole("button", { name: /^Entendido: 1 mensaje no se movió el 21 de noviembre/ }));
  expect(saw.mock.calls).toEqual([[ANA, wrong[1]]]);
});
