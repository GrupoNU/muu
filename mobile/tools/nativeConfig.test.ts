/** @jest-environment node */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExpoConfig } from "expo/config";

const root = join(__dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

/** app.config.ts as a build with these settings, and no other of ours, sees it. */
function configOf(settings: Readonly<Record<string, string>> = {}): ExpoConfig {
  const before = process.env;
  process.env = { ...Object.fromEntries(Object.entries(before).filter(([name]) => !name.includes("MUU_"))), MUU_COMMIT: "0123456", NODE_ENV: "test", ...settings };
  try {
    let config: ExpoConfig | undefined;
    jest.isolateModules(() => {
      config = jest.requireActual<{ readonly default: ExpoConfig }>("../app.config").default;
    });
    if (config === undefined) throw new Error("no config");
    return config;
  } finally {
    process.env = before;
  }
}

it("lets only an open build speak without encryption, and only to the machines around it", () => {
  const rules = (settings?: Readonly<Record<string, string>>): unknown => configOf(settings).ios?.infoPlist?.NSAppTransportSecurity;
  expect(rules()).toEqual({ NSAllowsArbitraryLoads: false, NSAllowsLocalNetworking: false });
  expect(rules({ EXPO_PUBLIC_MUU_TEST_TUNNEL: "mail.example.com=8099" })).toEqual({ NSAllowsArbitraryLoads: false, NSAllowsLocalNetworking: true });
});

it("makes signed builds on a machine that does not change by itself", () => {
  const { build } = JSON.parse(read("eas.json")) as { readonly build: Readonly<Record<string, { readonly extends?: string; readonly ios?: { readonly image?: string } }>> };
  for (const profile of ["testflight", "production"]) expect(build[build[profile]?.extends ?? ""]?.ios?.image).toMatch(/^macos-\w+-[\d.]+-xcode-[\d.]+$/);
});

it("asks for the same iOS everywhere: one whose decoders have the fixes of 2023", () => {
  const target = configOf().ios?.deploymentTarget;
  expect(target).toBe("16.7");
  for (const [module, name] of [["muu-device", "MuuDevice"], ["muu-mail", "MuuMail"], ["muu-push", "MuuPush"], ["muu-store", "MuuStore"], ["muu-write", "MuuWrite"]] as const) {
    expect(read(`modules/${module}/ios/${name}.podspec`)).toContain(`:ios => '${target ?? ""}'`);
  }
  const tests = read("modules/ios-test/MuuTests.xcodeproj/project.pbxproj").match(/IPHONEOS_DEPLOYMENT_TARGET = [\d.]+/g);
  expect(new Set(tests)).toEqual(new Set([`IPHONEOS_DEPLOYMENT_TARGET = ${target ?? ""}`]));
});
