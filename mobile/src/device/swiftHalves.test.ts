import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const modules = join(__dirname, "..", "..", "modules");
const read = (...path: string[]): string => readFileSync(join(modules, ...path), "utf8");
const namesOf = (source: string): string[] => [...source.matchAll(/\b(?:Async)?Function\("(\w+)"\)/g)].map(([, name = ""]) => name).sort();
const kotlinOf = (module: string): string => {
  const folder = join(modules, module, "android", "src", "main", "java");
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith("Module.kt")).map((file) => readFileSync(join(folder, file), "utf8")).join("\n");
};

/**
 * JavaScript asks whether a module is there, and not whether each of its functions is: one
 * that only one of the two phones has closes the app on the other, as it starts.
 */
it.each([["muu-device", "MuuDevice"], ["muu-mail", "MuuMail"], ["muu-store", "MuuStore"], ["muu-write", "MuuWrite"]])("%s has the same functions on both phones", (module, name) => {
  const kotlin = namesOf(kotlinOf(module));
  expect(kotlin.length).toBeGreaterThan(4);
  expect(namesOf(read(module, "ios", `${name}Module.swift`))).toEqual(kotlin);
});

it("says of a module without a Swift half that it is not for iPhone, so that JavaScript finds none", () => {
  const all = readdirSync(modules).filter((name) => name.startsWith("muu-"));
  for (const module of all) {
    const { platforms } = JSON.parse(read(module, "expo-module.config.json")) as { readonly platforms: readonly string[] };
    expect([module, platforms.includes("apple")]).toEqual([module, readdirSync(join(modules, module)).includes("ios")]);
    expect(read(module, "index.ts")).toContain(module === "muu-device" ? "requireNativeModule" : "requireOptionalNativeModule");
  }
});
