import { screen } from "@testing-library/react-native";

import { openStore, renderWith } from "./test/render";
import { OpenBuildMark } from "./ui/OpenBuildMark";

jest.mock("expo-linking", () => ({ addEventListener: () => ({ remove: () => undefined }), getLinkingURL: () => null, clearInitialURL: () => undefined }));
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({ useLocales: () => [{ languageTag: "es-AR" }], useCalendars: () => [{ uses24hourClock: true }] }));

it("a build that can be looked into says so on the screen, and no other does", async () => {
  const store = await openStore();
  await renderWith(store, <OpenBuildMark isOpen />);
  expect(screen.getByText("Versión de prueba: no usar con correo real")).toBeTruthy();
  await screen.unmount();
  await renderWith(store, <OpenBuildMark isOpen={false} />);
  expect(screen.queryByText(/Versión de prueba/)).toBeNull();
  store.close();
});
