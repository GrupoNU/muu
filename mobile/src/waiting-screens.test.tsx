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
  const waiting: MailState["waiting"] = { [ANA]: { waiting: 1, trouble: "network", held: undefined }, [EVA]: { waiting: 2, trouble: "network", held: undefined } };
  await show(waiting, ANA);
  expect(screen.getByText("Lo que hiciste con 1 mensaje todavía no está en el servidor")).toBeTruthy();
  expect(screen.getByText("Sale solo cuando vuelva la conexión.")).toBeTruthy();
  await show(waiting);
  expect(screen.getByText("Lo que hiciste con 3 mensajes todavía no está en el servidor")).toBeTruthy();
});

it("asks before sending what is old, and does what the person says", async () => {
  const ask = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  const store = await show({ [ANA]: { waiting: 0, trouble: undefined, held: { messages: 12, since: Date.parse("2026-11-20T12:00:00Z") } } }, ANA);
  const settle = jest.spyOn(store, "settleHeld").mockResolvedValue();
  await fireEvent.press(screen.getByRole("button", { name: /Lo que hiciste con 12 mensajes desde el 20 de noviembre no se envió/ }));
  const buttons = ask.mock.calls[0]?.[2] as AlertButton[];
  expect(settle).not.toHaveBeenCalled();
  buttons.at(-1)?.onPress?.();
  buttons.at(-2)?.onPress?.();
  expect(settle.mock.calls).toEqual([[ANA, true], [ANA, false]]);
});
