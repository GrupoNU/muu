/**
 * Runs the build of tools/store-check on an emulator, says what it found, and looks for
 * its invented words in clear in everything the app has on the disk, and in the log.
 *
 *   node tools/store-check/run.mjs --serial emulator-5554 [--apk build/muu-x86_64-OPEN-not-for-real-mail.apk]
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const { values } = parseArgs({
  options: { serial: { type: "string" }, apk: { type: "string", default: join(root, "build", "muu-x86_64-OPEN-not-for-real-mail.apk") }, app: { type: "string", default: "com.example.muu" } },
});
const adb = join(process.env.ANDROID_HOME ?? "", "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
function device(...args) {
  const { status, stdout, stderr } = spawnSync(adb, [...(values.serial ? ["-s", values.serial] : []), ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (status !== 0 && args[0] !== "shell") throw new Error(`${args.join(" ")}\n${stderr}`);
  return stdout;
}
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The ones of wire.ts, in what SQLite, a preferences file or a log would write them. */
const WORDS = ["zanahorias", "nobody.7731"];

spawnSync(adb, [...(values.serial ? ["-s", values.serial] : []), "uninstall", values.app]);
device("install", values.apk);
device("shell", "am", "force-stop", values.app);
device("logcat", "-c");
device("shell", "am", "start", "-W", "-n", `${values.app}/.MainActivity`);
let lines = [];
for (let waited = 0; waited < 300_000 && !lines.some((line) => line.startsWith("done ")); waited += 1000) {
  pause(1000);
  lines = [...device("logcat", "-d", "-s", "ReactNativeJS:V", "-v", "raw").matchAll(/MUUSTORE (.+)/g)].map(([, line]) => line.replace(/'?\r?$/, ""));
}
console.log(lines.join("\n"));
let wrong = Number(lines.find((line) => line.startsWith("done "))?.slice(5) ?? 1);

const inside = (command) => device("shell", `run-as ${values.app} sh -c '${command}'`).trim();
const files = inside("find . -type f | wc -l");
if (!(Number(files) > 5)) throw new Error(`The files of the app cannot be seen (${files}). Was it built with EXPO_PUBLIC_MUU_STORE_CHECK=1?`);
const databases = inside("find . -name own.db* | wc -l");
const found = (word) => inside(`grep -rlaF ${word} . 2>/dev/null`);
// The search has to be able to find something: a word put there for it.
inside("echo canary.7731 > files/canary.txt");
if (!found("canary.7731").includes("canary.txt")) throw new Error("The search does not find what is there.");
inside("rm files/canary.txt");
for (const word of WORDS) {
  const where = found(word);
  const logged = device("logcat", "-d").includes(word);
  if (where !== "" || logged) wrong += 1;
  console.log(`${where === "" && !logged ? "ok" : "FAIL"} "${word}" is not in clear in ${files} files (${databases} of own.db), nor in the log ${where}`);
}
/** The process alone, without a screen nor JavaScript: a receiver that only the shell can call. What is in clear goes there and then. */
const wake = () => {
  device("shell", "am", "force-stop", values.app);
  device("logcat", "-c");
  device("shell", "am", "broadcast", "-a", "androidx.profileinstaller.action.BENCHMARK_OPERATION", "-n", `${values.app}/androidx.profileinstaller.ProfileInstallReceiver`);
  for (let waited = 0; waited < 20_000 && device("shell", "pidof", values.app).trim() === ""; waited += 250) pause(250);
  pause(1_500);
  if (device("shell", "pidof", values.app).trim() === "") throw new Error("The process did not start.");
  if (device("logcat", "-d", "-s", "ReactNativeJS:V", "-v", "raw").includes("MUUSTORE")) throw new Error("There was JavaScript: this proves nothing.");
};
const inClear = () => inside("cd cache/mail && find . -type f ! -name .lent").split(/\s+/).filter(Boolean).sort().join(" ");
const expect = (name, found, wanted) => {
  if (found !== wanted) wrong += 1;
  console.log(`${found === wanted ? "ok" : "FAIL"} ${name}: ${found === "" ? "nothing" : found}`);
};
expect("in clear with the app open", inClear(), "./check/data/b ./check/lent/plan.txt ./check/old/a.txt");
wake();
expect("in clear once the process starts, what another app may be opening", inClear(), "./check/lent/plan.txt");
inside("touch -d 2020-01-01T00:00:00 cache/mail/check/lent/.lent");
wake();
expect("and an hour later", inClear(), "");

/** The app starts again on what there is, and says when it begins to move the drafts. */
const said = () => [...device("logcat", "-d", "-s", "ReactNativeJS:V", "-v", "raw").matchAll(/MUUSTORE (.+)/g)].map(([, line]) => line.replace(/'?\r?$/, ""));
const again = () => {
  device("shell", "am", "force-stop", values.app);
  device("logcat", "-c");
  device("shell", "am", "start", "-W", "-n", `${values.app}/.MainActivity`);
  for (let waited = 0; waited < 120_000 && !said().includes("moving"); waited += 100) pause(100);
};
let cuts = 0;
for (const ms of [150, 400, 700, 1_000, 1_500, 2_200]) {
  again();
  pause(ms);
  if (said().some((line) => line.startsWith("done "))) break;
  cuts += 1;
}
again();
for (let waited = 0; waited < 120_000 && !said().some((line) => line.startsWith("done ")); waited += 500) pause(500);
console.log(`Killed ${cuts} times while the drafts moved.\n${said().join("\n")}`);
wrong += Number(said().find((line) => line.startsWith("done "))?.slice(5) ?? 1);
console.log(wrong === 0 ? "All of it held." : `${wrong} did not hold.`);
process.exit(wrong === 0 ? 0 : 1);
