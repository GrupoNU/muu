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
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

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
    ...(compileSdk ? [`-Pandroid.compileSdkVersion=${compileSdk}`] : []),
  ],
  android,
);

const apk = join(out, `muu-store-bench-${values.abi.replaceAll(",", "+")}.apk`);
copyFileSync(join(android, "app", "build", "outputs", "apk", "release", "app-release.apk"), apk);
console.log(`\n${apk}\n${(statSync(apk).size / 1024 / 1024).toFixed(1)} MB`);
