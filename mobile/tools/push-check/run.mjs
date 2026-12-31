/**
 * Takes the place of Google, for the app on an emulator: whatever the server of
 * serve.test.ts has for the phone is put in by the door of the build (README.md,
 * "Notifications"). Never for a phone that somebody uses.
 *
 *   node tools/push-check/run.mjs --serial emulator-5554 [--port 8097] [--app com.example.muu]
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { serial: { type: "string" }, port: { type: "string", default: "8097" }, app: { type: "string", default: "com.example.muu" } } });
if (values.serial?.startsWith("emulator-") !== true) throw new Error("--serial has to name an emulator");
const adb = join(process.env.ANDROID_HOME ?? "", "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");

const { fetch } = globalThis;
for (;;) {
  const queue = await fetch(`http://127.0.0.1:${values.port}/check/queue`).then((answer) => answer.json(), () => undefined);
  if (queue === undefined) break;
  for (const { m, silent } of queue) {
    // What Google does for what has to be seen: the app may work for a moment, although nobody opened it.
    if (!silent) spawnSync(adb, ["-s", values.serial, "shell", "cmd", "deviceidle", "tempwhitelist", "-d", "20000", values.app]);
    const { status, stdout, stderr } = spawnSync(adb, ["-s", values.serial, "shell", "am", "broadcast", "-n", `${values.app}/expo.modules.muupush.Door`, "--es", "v", "1", "--es", "m", m, ...(silent ? ["--ez", "silent", "true"] : [])], { encoding: "utf8" });
    console.log(`${silent ? "silent" : "visible"} ${status === 0 && stdout.includes("Broadcast completed") ? "taken" : `not taken: ${stdout}${stderr}`}`);
  }
  await wait(300);
}
