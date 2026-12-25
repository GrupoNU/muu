/**
 * Lists the third-party code inside the app, for its "Components by others"
 * screen: src/legal/third-party.json.
 *
 *   npm run licenses          rewrite the file
 *   npm run licenses:check    fail if it is out of date, or if anything in the
 *                             app has a license the AGPL cannot take in (CI)
 *
 * The list comes from what the app contains, not from package.json: the
 * packages the bundler really used, for both platforms, and the ones with
 * native code that autolinking compiles in. Development tools are not in it.
 *
 * Not covered yet: the libraries Gradle and CocoaPods bring in by themselves
 * (AndroidX, OkHttp, Fresco...). The store release (epic M13) needs them too.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const target = join(root, "src", "legal", "third-party.json");

/** Licenses that may be combined into a work under the AGPL-3.0. */
const COMPATIBLE = new Set([
  "0BSD", "Apache-2.0", "BlueOak-1.0.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0",
  "ISC", "MIT", "MIT-0", "Python-2.0", "Unlicense", "Zlib",
]);

/** In the app without being an npm package that says so. */
const EXTRA = [
  {
    name: "Material Symbols (Google)",
    version: "outlined, 400",
    license: "Apache-2.0",
    textOf: "typescript",
    file: "LICENSE.txt",
  },
  {
    name: "SQLCipher (Zetetic LLC)",
    version: "4.21.0",
    license: "BSD-3-Clause",
    textOf: "@op-engineering/op-sqlite",
    file: "cpp/sqlcipher/LICENSE.txt",
  },
  {
    name: "OpenSSL",
    version: "3.5.10",
    license: "Apache-2.0",
    textOf: "typescript",
    file: "LICENSE.txt",
  },
];

function npx(args) {
  const result = spawnSync("npx", args, {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.status !== 0) throw new Error(`npx ${args.join(" ")} failed`);
  return result.stdout;
}

/** The package folder a file belongs to, whatever the nesting. */
function packageDir(file) {
  const normal = file.replaceAll("\\", "/");
  const at = normal.lastIndexOf("node_modules/");
  if (at === -1) return undefined;
  const parts = normal.slice(at + "node_modules/".length).split("/");
  const name = parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const path = normal.slice(0, at) + "node_modules/" + name;
  return path.startsWith("/node_modules") || path.startsWith("node_modules")
    ? join(root, path)
    : path;
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

function bundled() {
  const out = mkdtempSync(join(tmpdir(), "muu-licenses-"));
  try {
    npx(["expo", "export", "--platform", "android", "--platform", "ios", "--source-maps", "--output-dir", out]);
    return walk(out)
      .filter((file) => file.endsWith(".map"))
      .flatMap((file) => JSON.parse(readFileSync(file, "utf8")).sources);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function linked(platform) {
  const config = JSON.parse(
    npx(["expo-modules-autolinking", "react-native-config", "--json", "--platform", platform]),
  );
  const modules = JSON.parse(
    npx(["expo-modules-autolinking", "resolve", "--json", "--platform", platform]),
  ).modules;
  return [
    ...Object.values(config.dependencies).map((dependency) => dependency.root),
    ...modules.map((module) => join(root, "node_modules", module.packageName)),
  ];
}

const dirs = new Set(
  [
    ...bundled().map(packageDir),
    ...linked("android").map((dir) => packageDir(`${dir}/x`)),
    ...linked("ios").map((dir) => packageDir(`${dir}/x`)),
    join(root, "node_modules", "react-native"),
  ].filter((dir) => dir !== undefined && existsSync(join(dir, "package.json"))),
);

const texts = [];
function textIndex(dir, only) {
  const file =
    only ??
    readdirSync(dir)
      .sort()
      .find((name) => /^(licen[cs]e|copying)(\.|-|$)/i.test(name));
  if (file === undefined) return null;
  const text = readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n").trim();
  const known = texts.indexOf(text);
  return known === -1 ? texts.push(text) - 1 : known;
}

const packages = [...dirs]
  .map((dir) => ({ dir, ...JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) }))
  .filter(({ name, version }) => name !== undefined && version !== undefined && name !== "@muu/core")
  .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1))
  .filter((item, i, all) => item.name !== all[i - 1]?.name || item.version !== all[i - 1]?.version)
  .map(({ dir, name, version, license }) => ({
    name,
    version,
    license: typeof license === "string" ? license : "unknown",
    text: textIndex(dir),
  }));
for (const { name, version, license, textOf, file } of EXTRA) {
  packages.push({ name, version, license, text: textIndex(join(root, "node_modules", textOf), file) });
}

const refused = packages.filter(
  ({ license }) =>
    !license
      .replace(/[()]/g, "")
      .split(/ OR /)
      .some((choice) => choice.split(/ AND /).every((part) => COMPATIBLE.has(part.trim()))),
);
if (refused.length > 0) {
  console.error("These cannot be shipped in an AGPL-3.0 app without a decision:");
  for (const { name, version, license } of refused) console.error(`  ${name} ${version}: ${license}`);
  process.exit(1);
}

const json = `${JSON.stringify({ packages, texts }, null, 1)}\n`;
if (process.argv.includes("--check")) {
  if (!existsSync(target) || readFileSync(target, "utf8").replace(/\r\n/g, "\n") !== json) {
    console.error("src/legal/third-party.json is out of date: run `npm run licenses`.");
    process.exit(1);
  }
} else {
  writeFileSync(target, json);
}
console.log(`${packages.length} packages, ${texts.length} license texts`);
