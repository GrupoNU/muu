/**
 * Takes the place of Google or Apple, for the app on an emulator or a simulator: whatever
 * the server of serve.test.ts has for the phone is put in by the door of the build, or by
 * Xcode's own (README.md, "Notifications"). Never for a phone that somebody uses.
 *
 *   node tools/push-check/run.mjs --serial emulator-5554 [--port 8097] [--app com.example.muu]
 *   node tools/push-check/run.mjs --simulator <its id> [--port 8097] [--app com.example.muu]
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { serial: { type: "string" }, simulator: { type: "string" }, port: { type: "string", default: "8097" }, app: { type: "string", default: "com.example.muu" } } });
if (values.simulator === undefined && values.serial?.startsWith("emulator-") !== true) throw new Error("--serial has to name an emulator, or --simulator one of Xcode's");
const adb = join(process.env.ANDROID_HOME ?? "", "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");

/** What Google does for what has to be seen: the app may work for a moment, although nobody opened it. */
function toAndroid({ m, silent }) {
  if (!silent) spawnSync(adb, ["-s", values.serial, "shell", "cmd", "deviceidle", "tempwhitelist", "-d", "20000", values.app]);
  const { status, stdout, stderr } = spawnSync(adb, ["-s", values.serial, "shell", "am", "broadcast", "-n", `${values.app}/expo.modules.muupush.Door`, "--es", "v", "1", "--es", "m", m, ...(silent ? ["--ez", "silent", "true"] : [])], { encoding: "utf8" });
  return status === 0 && stdout.includes("Broadcast completed") ? undefined : `${stdout}${stderr}`;
}

/** Byte by byte what the relay gives to Apple (internal/relay/apns.go). */
function toIphone({ m, silent }) {
  const aps = silent ? { "content-available": 1 } : { alert: { "title-loc-key": "push_fallback_title", "loc-key": "push_fallback_body" }, "mutable-content": 1, sound: "default" };
  const { status, stdout, stderr } = spawnSync("xcrun", ["simctl", "push", values.simulator, values.app, "-"], { encoding: "utf8", timeout: 60_000, input: JSON.stringify({ aps, muu: { v: 1, m } }) });
  return status === 0 ? undefined : `${stdout}${stderr}`;
}

const { fetch } = globalThis;
/** In a row. A server that is busy drops a question now and then; one that ended answers none. */
let unanswered = 0;
while (unanswered < 20) {
  const queue = await fetch(`http://127.0.0.1:${values.port}/check/queue`).then((answer) => answer.json(), () => undefined);
  unanswered = queue === undefined ? unanswered + 1 : 0;
  for (const one of queue ?? []) {
    const problem = values.simulator === undefined ? toAndroid(one) : toIphone(one);
    console.log(`${one.silent ? "silent" : "visible"} ${problem === undefined ? "taken" : `not taken: ${problem}`}`);
  }
  await wait(300);
}
