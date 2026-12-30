/** What the module of the stores is asked. It never answers. */
const mockAsked: string[] = [];
jest.mock("../../modules/muu-store", () => ({
  nativeStores: new Proxy({}, {
    get: (_target, name) => () => {
      mockAsked.push(String(name));
      return new Promise(() => undefined);
    },
  }),
}));
jest.mock("../store/opSqlite", () => ({ opSqlite: () => new Promise(() => undefined) }));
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
 * The condition for the stores to be on (docs/specs/L2-mobile-store.md §6.2): with a module
 * that never answers, the app of this phone opens, and what is outside of the stores is
 * erased in time. That it is all gone is not said.
 */
it("starts, and erases what is outside of the stores, when they never answer", async () => {
  const { thisPhone } = jest.requireActual<typeof import("./phone")>("./phone");
  const { SignIns } = jest.requireActual<typeof import("./signIns")>("./signIns");
  expect(thisPhone.stores).toBeDefined();
  expect(thisPhone.driver).toBeDefined();

  const server = { host: "mail.example.com", issuer: "https://mail.example.com" };
  mockHeld.set("signins", JSON.stringify(["one", "two"]));
  for (const id of ["one", "two"]) {
    mockHeld.set(`signin.${id}`, JSON.stringify({ id, server, login: `${id}@example.com`, client: { clientId: "c" }, accounts: [] }));
    mockHeld.set(`tokens.${id}`, JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: 1 }));
  }
  const signIns = new SignIns({ ...thisPhone, files: undefined, isNewInstall: () => false, setTimer: (work, ms) => setTimeout(work, ms / 50), fetchImpl: () => Promise.reject(new TypeError("offline")) });
  await signIns.load();
  expect(signIns.getState().signIns).toHaveLength(2);
  await signIns.end("one", { reason: "user_revoked", wipe: true });
  expect(mockHeld.has("tokens.one")).toBe(false);
  expect(signIns.getState().signIns[0]?.ended).toMatchObject({ wipe: true, erased: false });
  expect(await signIns.remove("two")).toBe(false);
  expect(mockHeld.has("tokens.two")).toBe(false);
  // It stays, for the next start to finish.
  expect(mockHeld.get("signin.two")).toContain('"wipe":true');
  expect(mockAsked).toContain("orders");
}, 30_000);
