/**
 * How fast the app is on a phone, with invented mail, in about a minute and a half:
 *
 *   node tools/speed-check/run.mjs --serial emulator-5554 [--only start,scroll,search] [--starts 5] [--port 8099] [--app com.example.muu] [--offline]
 *
 * The app is one built for tools/kept-check without MUU_OPEN_BUILD (README.md), signed in, with its
 * inbox on the first screen, on a phone that is awake and unlocked. `--offline` takes the server
 * away meanwhile, and the network of the phone too: airplane mode, that is turned off at the end.
 *
 * Nothing of it listens inside of the phone: the times are those of the system's log, where the
 * app says when what the person waits for is there (src/build/mark.ts), and the frames are the
 * ones that Android counts by itself. So it does not slow down what it measures.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    serial: { type: "string" },
    only: { type: "string", default: "start,scroll,search" },
    starts: { type: "string", default: "5" },
    port: { type: "string", default: "8099" },
    app: { type: "string", default: "com.example.muu" },
    offline: { type: "boolean", default: false },
  },
});
const { serial, app, port } = values;
if (serial === undefined) throw new Error("--serial has to name one phone: adb devices");
const adb = join(process.env.ANDROID_HOME ?? "", "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");

function run(...args) {
  const { status, stdout, stderr } = spawnSync(adb, ["-s", serial, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
  if (status !== 0) throw new Error(`adb ${args.join(" ")}: ${stderr || stdout}`);
  return stdout;
}
const shell = (command) => run("shell", command);

/** What the log says of the app: when it was asked for, and its marks, in milliseconds. */
function said() {
  return shell("logcat -d -v epoch -s ReactNativeJS:V ActivityTaskManager:I ActivityManager:I")
    .split("\n")
    .flatMap((line) => {
      const at = Number(/^\s*(\d+\.\d+)/.exec(line)?.[1]) * 1000;
      const mark = /muu-mark (\w+)/.exec(line)?.[1];
      if (mark !== undefined) return [{ what: mark, at }];
      if (/START u0 /.test(line) && line.includes(`${app}/`)) return [{ what: "tap", at }];
      if (/Displayed /.test(line) && line.includes(`${app}/`)) return [{ what: "drawn", at }];
      return [];
    });
}

async function until(what, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(200)) {
    const all = said();
    if (all.some((one) => one.what === what)) return all;
  }
  throw new Error(`Nothing said "${what}". Is it a build for tests, signed in?`);
}

const middle = (numbers) => numbers.toSorted((a, b) => a - b)[Math.floor(numbers.length / 2)];
const show = (what, numbers) => console.log(`${what.padEnd(38)} ${String(Math.round(middle(numbers))).padStart(6)} ms   (${numbers.map(Math.round).join(", ")})`);

const [width, height] = /(\d+)x(\d+)/.exec(shell("wm size").split("\n").findLast((line) => line.includes("x")) ?? "")?.slice(1).map(Number) ?? [720, 1600];
const point = Number(/(\d+)\s*$/.exec(shell("wm density").trim())?.[1] ?? 160) / 160;

async function start() {
  shell(`am force-stop ${app}`);
  await wait(1500);
  run("logcat", "-c");
  shell(`am start -n ${app}/.MainActivity`);
  const all = await until("list");
  const at = (what) => (all.find((one) => one.what === what)?.at ?? NaN) - (all.find((one) => one.what === "tap")?.at ?? NaN);
  return { drawn: at("drawn"), first: at("first"), list: at("list") };
}

async function starts() {
  const all = [];
  for (let n = 0; n < Number(values.starts); n += 1) all.push(await start());
  show("From the tap to the first frame", all.map(({ drawn }) => drawn));
  show("— to the first screen in JavaScript", all.map(({ first }) => first));
  show("— to the list", all.map(({ list }) => list));
}

async function scroll() {
  await start();
  await wait(4000);
  const times = [];
  for (let round = 0; round < 3; round += 1) {
    shell(`dumpsys gfxinfo ${app} reset`);
    for (let n = 0; n < 8; n += 1) shell(`input swipe ${width / 2} ${Math.round(height * 0.75)} ${width / 2} ${Math.round(height * 0.3)} 150; sleep 0.6`);
    const text = shell(`dumpsys gfxinfo ${app}`);
    const number = (name) => Number(new RegExp(`${name}: (\\d+)`).exec(text)?.[1]);
    const total = number("Total frames rendered");
    times.push(`${total} frames, ${Math.round((100 * number("Janky frames")) / total)} % late, p50 ${number("50th percentile")}, p90 ${number("90th percentile")}, p95 ${number("95th percentile")}, p99 ${number("99th percentile")} ms`);
  }
  for (const line of times) console.log(`Scrolling: ${line}`);
}

async function search() {
  await start();
  await wait(3000);
  const bar = Number(/statusBars[^\n]*?frame=\[0,0\]\[\d+,(\d+)\]/.exec(shell("dumpsys window | grep -m1 statusBars"))?.[1] ?? 24 * point);
  for (const word of ["medico", "zanahorias", "factura"]) {
    const times = [];
    for (let n = 0; n < 3; n += 1) {
      shell(`input tap ${width / 2} ${Math.round(bar + 32 * point)}`);
      await wait(1500);
      shell(`input text ${word}`);
      await wait(800);
      run("logcat", "-c");
      shell("input keyevent 66");
      const all = await until("found");
      times.push(all.find(({ what }) => what === "found").at - all.find(({ what }) => what === "asked").at);
      await wait(1200);
      // Out of the search, whatever has the keyboard.
      shell("input keyevent 4");
      await wait(1200);
    }
    show(`Search "${word}", to its results`, times);
  }
}

const kinds = { start: starts, scroll, search };
if (values.offline) {
  shell("cmd connectivity airplane-mode enable");
  spawnSync(adb, ["-s", serial, "reverse", "--remove", `tcp:${port}`]);
} else run("reverse", `tcp:${port}`, `tcp:${port}`);
try {
  console.log(`${shell("getprop ro.product.model").trim()}, Android ${shell("getprop ro.build.version.release").trim()}${values.offline ? ", without a connection" : ""}`);
  for (const kind of values.only.split(",")) await kinds[kind]();
} finally {
  if (values.offline) {
    shell("cmd connectivity airplane-mode disable");
    run("reverse", `tcp:${port}`, `tcp:${port}`);
  }
}
