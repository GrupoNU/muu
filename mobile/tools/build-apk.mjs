/**
 * Builds an installable release APK on this machine, signed with a local key.
 *
 *   npm run apk                      both ARM ABIs, which cover real phones
 *   npm run apk -- --abi x86_64      for an emulator
 *   npm run apk -- --clean           generate android/ again from nothing
 *   npm run apk -- --keep-native     or leave it as it is
 *   npm run apk -- --exclude <task>  skip a Gradle task whose output is there
 *
 * The result is a test build: minified and optimised like a release, but
 * signed with a debug key generated here, which no store accepts.
 *
 * Environment: JAVA_HOME (JDK 17), ANDROID_HOME.
 *   MUU_ANDROID_COMPILE_SDK  compile against another installed platform than
 *                            the one Expo asks for.
 *   MUU_CXX_DIR              a short folder for the C++ build, for Windows and
 *                            its 260 character paths.
 *   MUU_CXX_JOBS             C++ compilers running at once; default 2.
 *   MUU_GRADLE_HEAP          Gradle's heap; default 2g.
 *   MUU_OPEN_BUILD           Its files can be looked at with `run-as`. For an emulator
 *                            and invented mail: tools/kept-check.
 *   MUU_PUSH_RELAY, MUU_GOOGLE_SERVICES, MUU_PUSH_DOOR
 *                            notices: see "Notifications" in README.md.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isOpenBuild } from "../src/build/buildInfo.ts";
import { apkFile, checkNetwork } from "./apkFile.js";
import { loadedDigest } from "./loadedDigest.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const android = join(root, "android");
const out = join(root, "build");
const { values } = parseArgs({
  options: {
    abi: { type: "string", default: "armeabi-v7a,arm64-v8a" },
    clean: { type: "boolean", default: false },
    "keep-native": { type: "boolean", default: false },
    exclude: { type: "string", multiple: true, default: [] },
  },
});

// One bundler process and two C++ compilers at a time. Java reserves a share of
// the machine's memory when it starts, and the C++ build starts one small Java
// program after another that need none of it.
const env = {
  MUU_CXX_JOBS: "2",
  MUU_METRO_WORKERS: "1",
  ...process.env,
  JAVA_TOOL_OPTIONS: "-Xms32m -XX:+UseSerialGC",
};

function run(command, args, cwd = root) {
  // The .bat wrappers of npx and gradlew need a shell on Windows.
  const shell = process.platform === "win32" && !command.endsWith(".exe");
  const { status, error } = spawnSync(command, args, { cwd, stdio: "inherit", shell, env });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

for (const name of ["JAVA_HOME", "ANDROID_HOME"]) {
  if (!process.env[name]) {
    console.error(`${name} is not set. See mobile/README.md.`);
    process.exit(1);
  }
}
mkdirSync(out, { recursive: true });

/**
 * The library that encrypts the mail was built by somebody else. Gradle takes one file and
 * no other (tools/withCheckedOpenssl.js). This looks again at what it has, because a
 * check that somebody turned off says nothing.
 */
function checkOpenssl() {
  const { group, name, version, sha256 } = JSON.parse(readFileSync(join(root, "tools", "openssl.json"), "utf8"));
  const cache = join(process.env.GRADLE_USER_HOME ?? join(homedir(), ".gradle"), "caches", "modules-2", "files-2.1", group, name);
  const versions = existsSync(cache) ? readdirSync(cache) : [];
  const files = versions.includes(version) ? readdirSync(join(cache, version), { recursive: true }).map(String) : [];
  const seen = [];
  for (const file of files) {
    const expected = sha256[file.split(/[\\/]/).at(-1)];
    const path = join(cache, version, file);
    if (!statSync(path).isFile()) continue;
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== expected) throw new Error(`${path} is not the file of tools/openssl.json. Nothing was built with it.`);
    seen.push(path);
  }
  return seen;
}
checkOpenssl();
run("node", [join("tools", "patch-native.mjs"), "--check"]);

const key = join(out, "debug.keystore");
if (!existsSync(key)) {
  const keytool = join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "keytool.exe" : "keytool");
  // Android's own convention for a debug key: public names and passwords.
  run(keytool, [
    "-genkeypair", "-v", "-keystore", key, "-storepass", "android", "-keypass", "android",
    "-alias", "androiddebugkey", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
    "-dname", "CN=Android Debug,O=Android,C=US",
  ]);
}

const prebuild = ["expo", "prebuild", "--platform", "android", "--no-install"];
if (!values["keep-native"]) run("npx", values.clean ? [...prebuild, "--clean"] : prebuild);
copyFileSync(key, join(android, "app", "debug.keystore"));

const compileSdk = process.env.MUU_ANDROID_COMPILE_SDK;
run(
  process.platform === "win32" ? `"${join(android, "gradlew.bat")}"` : "./gradlew",
  [
    ":app:assembleRelease",
    // One worker, no daemon and Kotlin inside Gradle's own process: slower,
    // and bounded, on a machine that has other things to do.
    "--no-daemon",
    "--max-workers=1",
    "-Dorg.gradle.parallel=false",
    `"-Dorg.gradle.jvmargs=-Xmx${process.env.MUU_GRADLE_HEAP ?? "2g"} -XX:MaxMetaspaceSize=768m -XX:+UseSerialGC -XX:CICompilerCount=2"`,
    "-Pkotlin.compiler.execution.strategy=in-process",
    // Never fetch SDK packages, nor accept their licences, behind your back.
    "-Pandroid.builder.sdkDownload=false",
    `-PreactNativeArchitectures=${values.abi}`,
    "--init-script",
    `"${join(root, "tools", "cxx.init.gradle")}"`,
    ...values.exclude.flatMap((task) => ["-x", `"${task}"`]),
    // Their files have to be looked at from outside. Never one that somebody uses.
    ...(process.env.EXPO_PUBLIC_MUU_STORE_CHECK || process.env.MUU_OPEN_BUILD || process.env.MUU_PUSH_DOOR ? ["-PmuuStoreCheck=1"] : []),
    ...(compileSdk ? [`-Pandroid.compileSdkVersion=${compileSdk}`] : []),
  ],
  android,
);

/** What was built, and not only what was there to build with: the library inside, against the one that was checked. */
function checkInside(apk) {
  const archive = checkOpenssl().find((path) => path.endsWith(".aar"));
  if (archive === undefined) throw new Error("Gradle used an OpenSSL that is not where it keeps its files.");
  const digest = (name, zip, path) => {
    const folder = join(out, "openssl", name);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    run(join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "jar.exe" : "jar"), ["xf", zip, path], folder);
    if (!existsSync(join(folder, path))) throw new Error(`${zip} has no ${path}.`);
    return loadedDigest(readFileSync(join(folder, path)));
  };
  for (const abi of values.abi.split(",")) {
    const inside = digest(`apk-${abi}`, apk, `lib/${abi}/libcrypto.so`);
    const checked = digest(`aar-${abi}`, archive, `prefab/modules/crypto/libs/android.${abi}/libcrypto.so`);
    if (inside !== checked) throw new Error(`The libcrypto.so for ${abi} in the APK is not the one of tools/openssl.json. The APK was not kept.`);
  }
}

const built = join(android, "app", "build", "outputs", "apk", "release", "app-release.apk");
checkInside(built);
const tools = join(process.env.ANDROID_HOME, "build-tools");
const [newest] = readdirSync(tools).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
const { status, stdout } = spawnSync(join(tools, newest, process.platform === "win32" ? "aapt2.exe" : "aapt2"), ["dump", "xmltree", "--file", "AndroidManifest.xml", built], { encoding: "utf8", maxBuffer: 1 << 26 });
if (status !== 0) throw new Error("The manifest of the APK cannot be read. The APK was not kept.");
checkNetwork({ manifest: stdout, isSaid: isOpenBuild(process.env) });
const apk = join(out, apkFile({ abi: values.abi, manifest: stdout, isSaid: isOpenBuild(process.env) }));
copyFileSync(built, apk);
console.log(`\n${apk}\n${(statSync(apk).size / 1024 / 1024).toFixed(1)} MB`);
