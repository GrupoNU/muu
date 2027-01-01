/** @jest-environment node */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import withExtensions from "./withExtensions";

type Mod = (mod: { modResults: unknown; modRequest: object }) => Promise<{ modResults: never }>;
interface Target {
  readonly name: string;
  readonly buildPhases: readonly { readonly value: string; readonly comment: string }[];
  readonly dependencies: readonly object[];
}

const xcode = jest.requireActual<{ readonly project: (path: string) => { parseSync(): void; writeSync(): string; hash: { project: { objects: Record<string, Record<string, never>> } } } }>("xcode");
const APP = { name: "Muu", slug: "muu", version: "0.1.0", ios: { bundleIdentifier: "com.example.muu", deploymentTarget: "16.7" } };
let folder = "";

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "muu-ios-"));
  // The project that Expo starts every app from.
  execFileSync("tar", ["-xzf", "-", "package/ios"], { cwd: folder, input: readFileSync(join(__dirname, "..", "node_modules", "expo", "template.tgz")) });
});
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** What `prebuild` leaves. */
async function built(options: Parameters<typeof withExtensions>[1]) {
  const { mods } = withExtensions(structuredClone(APP), options) as unknown as { readonly mods: { readonly ios: Record<"xcodeproj" | "entitlements" | "infoPlist" | "dangerous", Mod> } };
  const platformProjectRoot = join(folder, `${options.push}-${options.share}`);
  const project = xcode.project(join(folder, "package", "ios", "HelloWorld.xcodeproj", "project.pbxproj"));
  project.parseSync();
  const modRequest = { platformProjectRoot };
  await mods.ios.xcodeproj({ modResults: project, modRequest });
  // Again over what it left, as without --clean.
  await mods.ios.xcodeproj({ modResults: project, modRequest });
  await mods.ios.dangerous({ modResults: undefined, modRequest });
  const { modResults: rights } = await mods.ios.entitlements({ modResults: {}, modRequest });
  const { modResults: info } = await mods.ios.infoPlist({ modResults: {}, modRequest });
  const { objects } = project.hash.project;
  const targets = Object.entries(objects.PBXNativeTarget ?? {}).flatMap(([id, one]) => (id.endsWith("_comment") ? [] : [one as Target]));
  return { text: project.writeSync(), objects, targets, rights: rights as object, info: info as object, read: (path: string) => readFileSync(join(platformProjectRoot, path), "utf8"), has: (path: string) => existsSync(join(platformProjectRoot, path)) };
}

const named = (targets: readonly Target[], name: string): Target => {
  const found = targets.find((one) => one.name.replaceAll('"', "") === name);
  if (found === undefined) throw new Error(`no target ${name}`);
  return found;
};

type Objects = Record<string, Record<string, never>>;

/** What is compiled in one of them, by the phase and not by the folder it is shown in. */
function codeOf(objects: Objects, target: Target): readonly string[] {
  const phase = target.buildPhases.find(({ comment }) => comment === "Sources")?.value ?? "";
  const { files } = objects.PBXSourcesBuildPhase?.[phase] as unknown as { readonly files: readonly { readonly value: string }[] };
  return files.map(({ value }) => {
    const { fileRef } = objects.PBXBuildFile?.[value] as unknown as { readonly fileRef: string };
    return (objects.PBXFileReference?.[fileRef] as unknown as { readonly path: string }).path.replaceAll('"', "");
  });
}

const textOf = (path: string): string => readFileSync(join(__dirname, "..", "modules", path.slice("../modules/".length)), "utf8");

it("adds nothing of notices to an app that was built without", async () => {
  const { targets, rights, info, has, text } = await built({ push: false, share: false });
  expect(targets.map(({ name }) => name)).not.toContain('"MuuNotices"');
  expect(JSON.stringify([rights, info])).not.toMatch(/push|aps|remote/i);
  expect(has("MuuNotices")).toBe(false);
  expect(text).not.toContain("muu-push");
});

it("puts the one of the notices inside the app, once, with a group that is only theirs", async () => {
  const { targets, rights, info, read, text } = await built({ push: true, share: false });
  expect(targets.filter(({ name }) => name.includes("MuuNotices"))).toHaveLength(1);
  const app = named(targets, "HelloWorld");
  expect(app.dependencies).toHaveLength(1);
  // Xcode finds a circle when it is copied after the scripts.
  expect(app.buildPhases.map(({ comment }) => comment)).toEqual(["[CP] Check Pods Manifest.lock", "Sources", "Frameworks", "Resources", "Copy Files", "Bundle React Native code and images", "[CP] Copy Pods Resources"]);
  expect(rights).toMatchObject({ "aps-environment": "development", "com.apple.security.application-groups": expect.arrayContaining(["group.com.example.muu.push"]) as unknown });
  expect(info).toMatchObject({ MuuPushGroup: "group.com.example.muu.push", MuuLater: "com.example.muu.later", BGTaskSchedulerPermittedIdentifiers: ["com.example.muu.later"], UIBackgroundModes: ["fetch", "remote-notification"] });
  const own = read("MuuNotices/MuuNotices.entitlements");
  expect(own.match(/<string>.*<\/string>/g)).toEqual(["<string>group.com.example.muu.push</string>"]);
  // Nothing of the Keychain of the app.
  expect(own).not.toContain("keychain");
  const about = read("MuuNotices/Info.plist");
  for (const word of ["com.apple.usernotifications.service", "$(PRODUCT_MODULE_NAME).NotificationService", "group.com.example.muu.push", "com.example.muu.later", "0.1.0"]) expect(about).toContain(`<string>${word}</string>`);
  expect(read("MuuNotices/PrivacyInfo.xcprivacy")).toContain("C617.1");
  expect(text).toMatch(/PRODUCT_BUNDLE_IDENTIFIER = "?com\.example\.muu\.notices"?;/);
});

it("gives it the code that opens and says, and none that signs in, asks the network or reads the mail", async () => {
  const { objects, targets } = await built({ push: true, share: false });
  const files = codeOf(objects, named(targets, "MuuNotices"));
  expect(new Set(files.map((path) => path.split("/").slice(2, -1).join("/")))).toEqual(new Set(["muu-push/ios/core", "muu-push/ios/service", "muu-device/ios/device"]));
  expect(files.filter((path) => path.includes("muu-device")).map((path) => path.split("/").at(-1))).toEqual(["DeviceFailure.swift", "EnclaveKeys.swift", "Latch.swift", "PrivateFolder.swift", "SealingKeys.swift"]);
  for (const path of files) {
    const text = textOf(path);
    expect(text).not.toMatch(/URLSession|NSLog|os_log|Logger\(|print\(|DeviceKeys|mail\.db|own\.db/);
  }
});

it("puts both, each with its own group, and the share sheet has no key that opens anything", async () => {
  const { targets, objects, rights, read, info } = await built({ push: true, share: true });
  expect(named(targets, "HelloWorld").buildPhases.filter(({ comment }) => comment === "Copy Files")).toHaveLength(1);
  const copies = Object.entries(objects.PBXCopyFilesBuildPhase ?? {}).filter(([id]) => !id.endsWith("_comment"));
  expect(copies.map(([, one]) => (one as { readonly files: readonly { readonly comment: string }[] }).files.map(({ comment }) => comment))).toEqual([["MuuNotices.appex in Copy Files", "MuuShare.appex in Copy Files"]]);
  expect(rights).toMatchObject({ "com.apple.security.application-groups": ["group.com.example.muu.push", "group.com.example.muu.share"] });
  expect(info).toMatchObject({ MuuShareGroup: "group.com.example.muu.share" });
  expect(read("MuuShare/MuuShare.entitlements").match(/<string>.*<\/string>/g)).toEqual(["<string>group.com.example.muu.share</string>"]);
  expect(read("MuuShare/Info.plist")).not.toContain(".push");
  // It asks how much room is left.
  expect(read("MuuShare/PrivacyInfo.xcprivacy")).toContain("E174.1");
  const files = codeOf(objects, named(targets, "MuuShare"));
  expect(files.map((path) => path.split("/").slice(-2).join("/"))).toEqual(["door/Arrival.swift", "door/Letterbox.swift", "door/Parcel.swift", "share/ShareController.swift", "share/ShareSay.swift", "share/Sharing.swift", "device/DeviceFailure.swift", "device/Latch.swift", "device/PrivateFolder.swift"]);
  for (const path of files) expect(textOf(path)).not.toMatch(/LatchKey\(|SealingKeys|EnclaveKeys|SecItem|URLSession|NSLog|print\(/);
});

it("says to EAS which identifiers they need", () => {
  expect(withExtensions.appExtensions("com.example.muu", { push: true, share: false })).toEqual([
    { targetName: "MuuNotices", bundleIdentifier: "com.example.muu.notices", entitlements: { "com.apple.security.application-groups": ["group.com.example.muu.push"] } },
  ]);
  expect(withExtensions.appExtensions("com.example.muu", { push: false, share: false })).toEqual([]);
});
