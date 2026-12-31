/** @jest-environment node */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExpoConfig } from "expo/config";

const root = join(__dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

/** app.config.ts as a build with these settings, and no other of ours, sees it. */
function configOf(settings: Readonly<Record<string, string>> = {}): ExpoConfig {
  const before = process.env;
  process.env = { ...Object.fromEntries(Object.entries(before).filter(([name]) => !name.includes("MUU_"))), MUU_COMMIT: "0123456", ...settings } as NodeJS.ProcessEnv;
  try {
    let config: ExpoConfig | undefined;
    jest.isolateModules(() => {
      config = (jest.requireActual("../app.config") as { readonly default: ExpoConfig }).default;
    });
    if (config === undefined) throw new Error("no config");
    return config;
  } finally {
    process.env = before;
  }
}

it("asks for the same iOS everywhere: one whose decoders have the fixes of 2023", () => {
  const target = configOf().ios?.deploymentTarget;
  expect(target).toBe("16.7");
  for (const [module, name] of [["muu-device", "MuuDevice"], ["muu-mail", "MuuMail"], ["muu-store", "MuuStore"], ["muu-write", "MuuWrite"]] as const) {
    expect(read(`modules/${module}/ios/${name}.podspec`)).toContain(`:ios => '${target ?? ""}'`);
  }
  const tests = read("modules/ios-test/MuuTests.xcodeproj/project.pbxproj").match(/IPHONEOS_DEPLOYMENT_TARGET = [\d.]+/g);
  expect(new Set(tests)).toEqual(new Set([`IPHONEOS_DEPLOYMENT_TARGET = ${target ?? ""}`]));
});
