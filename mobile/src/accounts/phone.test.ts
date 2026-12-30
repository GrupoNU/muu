import { Keeper } from "../store/keeper";

/** Everything the module of the stores could be asked, and that nobody asks yet. */
const mockAsked: string[] = [];
jest.mock("../../modules/muu-store", () => ({
  nativeStores: new Proxy({}, {
    get: (_target, name) => () => {
      mockAsked.push(String(name));
      return new Promise(() => undefined);
    },
  }),
}));
jest.mock("../../modules/muu-device", () => ({
  __esModule: true,
  default: { sha256: () => "", random: () => "name", listKeys: () => Promise.resolve([]), deleteKey: () => Promise.resolve() },
}));
const mockHeld = new Map<string, string>();
jest.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: (name: string) => Promise.resolve(mockHeld.get(name) ?? null),
  setItemAsync: (name: string, value: string) => Promise.resolve(mockHeld.set(name, value)).then(() => undefined),
  deleteItemAsync: (name: string) => Promise.resolve(mockHeld.delete(name)).then(() => undefined),
}));

/**
 * The stores are not switched on (docs/specs/L2-mobile-store.md §14, S2 does it). Until
 * then this phone makes no folder and no key for them, and nothing waits for them: here
 * the module never answers, and starting and erasing end all the same.
 */
it("starts, and erases what there is, without asking anything of the stores", async () => {
  const { thisPhone } = jest.requireActual<typeof import("./phone")>("./phone");
  const { SignIns } = jest.requireActual<typeof import("./signIns")>("./signIns");
  expect(thisPhone.stores).toBeUndefined();

  const server = { host: "mail.example.com", issuer: "https://mail.example.com" };
  mockHeld.set("signins", JSON.stringify(["one", "two"]));
  for (const id of ["one", "two"]) {
    mockHeld.set(`signin.${id}`, JSON.stringify({ id, server, login: `${id}@example.com`, client: { clientId: "c" }, accounts: [] }));
    mockHeld.set(`tokens.${id}`, JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: 1 }));
  }
  const signIns = new SignIns({ ...thisPhone, files: undefined, isNewInstall: () => false, fetchImpl: () => Promise.reject(new TypeError("offline")) });
  await signIns.load();
  expect(signIns.keeper).not.toBeInstanceOf(Keeper);
  await signIns.end("one", { reason: "user_revoked", wipe: true });
  expect(mockHeld.has("tokens.one")).toBe(false);
  expect(signIns.getState().signIns[0]?.ended).toMatchObject({ erased: true });
  expect(await signIns.remove("two")).toBe(true);
  expect(mockAsked).toEqual([]);
  expect([...mockHeld.values()].join()).not.toContain('"store"');
}, 5_000);
