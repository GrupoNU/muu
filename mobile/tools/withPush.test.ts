import withPush from "./withPush";

const FIREBASE = { app: "1:1:android:abc", key: "invented", project: "p", sender: "123456789012" };

type Named = { $: Record<string, string> }[];
interface Application {
  $: Record<string, string>;
  "meta-data"?: Named;
  service?: Named;
  receiver?: Named;
  provider?: Named;
}
type Mod = (mod: { modResults: unknown; modRequest: object }) => Promise<{ modResults: never }>;

/** The files of `android/` after a build with this, over what the build before left. */
async function built(push: Parameters<typeof withPush>[1], before?: { manifest: { manifest: { $: object; application: [Application] } }; properties: { key: string; value: string }[] }) {
  const { mods } = withPush({ name: "x", slug: "x" }, push) as unknown as { mods: { android: { manifest: Mod; gradleProperties: Mod } } };
  const { manifest = { manifest: { $: {}, application: [{ $: { "android:name": ".MainApplication" }, service: [{ $: { "android:name": "other" } }] }] } }, properties = [{ type: "property", key: "other", value: "1" }] } = before ?? {};
  const { modResults: after } = (await mods.android.manifest({ modResults: manifest, modRequest: {} })) as { modResults: typeof manifest };
  const { modResults: values } = (await mods.android.gradleProperties({ modResults: properties, modRequest: {} })) as { modResults: { key: string; value: string }[] };
  const [app] = after.manifest.application;
  const names = (all: Named | undefined): string[] => (all ?? []).map(({ $ }) => $["android:name"] ?? "");
  return { manifest: after as never, properties: values, app, names, value: (key: string) => values.filter((one) => one.key === key).map(({ value }) => value) };
}

it("puts nothing of Google's, and no way in, in a plain build", async () => {
  const { app, names, value } = await built({ firebase: undefined, hasDoor: false });
  expect([names(app.service), names(app.receiver), names(app["meta-data"]), names(app.provider)]).toEqual([["other"], [], [], []]);
  expect([value("muu.push.firebase"), value("muu.push.door"), value("other")]).toEqual([["false"], ["false"], ["1"]]);
});

it("turns off whatever Firebase does by itself", async () => {
  const { app, names, value } = await built({ firebase: FIREBASE, hasDoor: false });
  expect(names(app.service)).toContain("expo.modules.muupush.GoogleService");
  expect(app.service?.at(-1)?.$["android:exported"]).toBe("false");
  expect(app.provider?.[0]?.$).toMatchObject({ "android:name": "com.google.firebase.provider.FirebaseInitProvider", "tools:node": "remove" });
  const off = (app["meta-data"] ?? []).filter(({ $ }) => /^(firebase|delivery)_/.test($["android:name"] ?? ""));
  expect(off).toHaveLength(5);
  expect(off.every(({ $ }) => $["android:value"] === "false")).toBe(true);
  expect(value("muu.push.firebase")).toEqual(["true"]);
});

it("leaves the way in only to who has the permission of the shell", async () => {
  const { app } = await built({ firebase: undefined, hasDoor: true });
  expect(app.receiver?.[0]?.$).toEqual({ "android:name": "expo.modules.muupush.Door", "android:exported": "true", "android:permission": "android.permission.DUMP" });
});

it("takes away what the build before had", async () => {
  const before = await built({ firebase: FIREBASE, hasDoor: true });
  const { app, names, value } = await built({ firebase: undefined, hasDoor: false }, before);
  expect([names(app.service), names(app.receiver), names(app["meta-data"]), names(app.provider)]).toEqual([["other"], [], [], []]);
  expect([value("muu.push.firebase"), value("muu.push.door")]).toEqual([["false"], ["false"]]);
});
