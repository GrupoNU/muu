import * as SecureStore from "expo-secure-store";

import { thisPhonesSearches, thisPhonesSettings } from "./thisPhone";

jest.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItem: jest.fn(() => null),
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItem: jest.fn(),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

it("keeps what somebody searched for, and the settings, on this phone and in no backup", async () => {
  thisPhonesSettings.change({});
  thisPhonesSearches().add([{ server: "https://mail.example.com", signInId: "s1", accountId: "a1" }], "zanahorias");
  await new Promise((done) => setTimeout(done, 10));
  const stored = [...jest.mocked(SecureStore.setItem).mock.calls, ...jest.mocked(SecureStore.setItemAsync).mock.calls];
  expect(stored.map(([name]) => name).sort()).toEqual(["muu.phone-settings", "muu.recent-searches"]);
  // The same service as always: on Android another one is another place, and what was there would be lost.
  for (const [, , options] of stored) expect(options).toEqual({ keychainAccessible: 1 });
});
