import { resolvePush } from "./pushInfo";

const FILE = JSON.stringify({
  project_info: { project_id: "invented", project_number: "123456789012" },
  client: [
    { client_info: { mobilesdk_app_id: "1:1:android:other", android_client_info: { package_name: "com.example.other" } }, api_key: [{ current_key: "other" }] },
    { client_info: { mobilesdk_app_id: "1:1:android:abc", android_client_info: { package_name: "com.example.muu" } }, api_key: [{ current_key: "invented-key" }] },
  ],
});
const RELAY = { MUU_PUSH_RELAY: "https://relay.example.com" };
const resolve = (env: Record<string, string>, text?: string) => resolvePush(env, "com.example.muu", () => text);

it("builds an app without notices when it was given nothing", () => {
  expect(resolve({})).toEqual({ relay: undefined, firebase: undefined, apns: false, hasDoor: false });
});

it("takes the names of its own app from the project", () => {
  expect(resolve(RELAY, FILE)).toEqual({
    relay: "https://relay.example.com",
    firebase: { app: "1:1:android:abc", key: "invented-key", project: "invented", sender: "123456789012" },
    apns: false,
    hasDoor: false,
  });
});

it("reads the file that it is told, and says when it is not there", () => {
  const read = jest.fn((_path: string): string | undefined => undefined);
  expect(() => resolvePush({ ...RELAY, MUU_GOOGLE_SERVICES: "/elsewhere/g.json" }, "com.example.muu", read)).toThrow("not there");
  expect(read).toHaveBeenCalledWith("/elsewhere/g.json");
});

it("builds nothing with half of it", () => {
  expect(() => resolve(RELAY)).toThrow("google-services.json");
  expect(() => resolve({}, FILE)).toThrow("MUU_PUSH_RELAY");
});

it("needs no Google when it has a way in for tests", () => {
  expect(resolve({ ...RELAY, MUU_PUSH_DOOR: "1" })).toEqual({ relay: "https://relay.example.com", firebase: undefined, apns: false, hasDoor: true });
});

it("needs no Google for an iPhone, and a relay all the same", () => {
  expect(resolve({ ...RELAY, MUU_PUSH_APNS: "1" })).toEqual({ relay: "https://relay.example.com", firebase: undefined, apns: true, hasDoor: false });
  expect(resolve({ ...RELAY, MUU_PUSH_APNS: "1" }, FILE)).toMatchObject({ apns: true, firebase: { project: "invented" } });
  expect(() => resolve({ MUU_PUSH_APNS: "1" })).toThrow("MUU_PUSH_RELAY");
});

it.each(["http://relay.example.com", "https://relay.example.com/", "https://relay.example.com/p", "https://user@relay.example.com", "relay.example.com", "https://a b"])("does not take %s for a relay", (relay) => {
  expect(() => resolve({ MUU_PUSH_RELAY: relay }, FILE)).toThrow("https origin");
});

it("repeats nothing of a file that it cannot use", () => {
  const other = FILE.replace("com.example.muu", "com.example.else");
  for (const text of [other, `{"secret`, FILE.replace(`"invented-key"`, `"with space"`)]) {
    const error = (() => { try { resolve(RELAY, text); } catch (thrown) { return String(thrown); } return ""; })();
    expect(error).not.toBe("");
    expect(error).not.toMatch(/secret|invented|with space/);
  }
});
