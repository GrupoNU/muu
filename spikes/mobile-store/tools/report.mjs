/**
 * The results as a table, from the log of a phone or from what "Share" gave:
 *
 *   adb logcat -d -s MuuBench:V | node tools/report.mjs
 *   node tools/report.mjs < results.json
 */
import { readFileSync } from "node:fs";

const text = readFileSync(0, "utf8");
let results;
if (text.trimStart().startsWith("{")) results = JSON.parse(text);
else {
  const parts = text.split(/\r?\n/).map((line) => line.replace(/^.*?MuuBench: /, ""));
  for (let from = 0; from < parts.length; from += 1) {
    if (!parts[from].startsWith("RESULT ")) continue;
    let joined = parts[from].slice(7);
    // The log cuts long lines: it goes on until it can be read.
    for (let to = from + 1; to <= parts.length; to += 1) {
      try {
        results = JSON.parse(joined);
        break;
      } catch {
        joined += parts[to] ?? "";
      }
    }
  }
}
if (results === undefined) throw new Error("No results there.");

const engines = ["expo", "op", "op-plain"].filter((name) => results[name] !== undefined);
const row = (name, read) => console.log(`| ${name} | ${engines.map((e) => { try { return read(results[e]) ?? "—"; } catch { return "—"; } }).join(" | ")} |`);
const spread = ({ p50, p95, max }) => `${p50} / ${p95} / ${max}`;
const { phone } = results;
console.log(`${phone.model}, Android ${phone.android}, ${phone.abi}, ${phone.cores} cores, ${phone.ramMb} MB; ${results.total} messages, ${results.bodies} with body; key opened in ${results.keyMs} ms; app idle ${results.idle?.pssMb?.toFixed(0)} MB\n`);
console.log(`| ms unless it says otherwise | ${engines.join(" | ")} |\n|---|${engines.map(() => "---|").join("")}`);
row("Filling, total", (e) => e.fill.totalMs);
row("— messages / conversations / bodies / words", (e) => Object.values(e.fill.partsMs).join(" / "));
row("— page of 500, p50 / p95 / max", (e) => spread(e.fill.pageOf500Ms));
row("Opening again + list + counts", (e) => `${e.reopened.openMs} + ${e.reopened.listMs} + ${e.reopened.countsMs}`);
for (const [i, cold] of (results.cold ?? []).entries()) row(`New process ${i + 1} (app up in ${cold.fromProcessStartMs}, key ${cold.keyMs}): open + list + counts`, (e) => { const name = engines.find((x) => results[x] === e); const c = cold[name]; return `${c.openMs} + ${c.listMs} + ${c.countsMs}`; });
row("Page of the list, p50 / p95 / max", (e) => spread(e.scroll));
row("— with the JavaScript thread waiting", (e) => spread(e.scrollBlocking));
row("List without the table of conversations", (e) => e.listWithoutConversations);
row("Delta of 100, p50 / p95 / max", (e) => spread(e.delta.batchOf100Ms));
row("— page of the list meanwhile", (e) => spread(e.delta.listMeanwhileMs));
row("— JavaScript thread: longest pause, over 50, over 100", (e) => `${e.delta.thread.longestMs}, ${e.delta.thread.over50}, ${e.delta.thread.over100}`);
for (const name of Object.keys(results[engines[0]]?.search ?? {})) row(`Search: ${name}`, (e) => { const s = e.search[name]; return s.p50 === undefined ? s.firstMs : `${s.firstMs}, then ${spread(s)} (${s.hits} of ${s.of})`; });
row("2,000 rows one by one", (e) => e.rows2000OneByOne.ms);
row("2,000 rows in one parameter", (e) => e.rows2000InOneParameter.ms);
row("Checkpoint", (e) => e.checkpointMs);
row("File, MB", (e) => e.filesMb["mail.db"]);
row("Memory of the app after filling / after searching, MB", (e) => `${e.fill.memory.pssMb.toFixed(0)} / ${e.memory.pssMb.toFixed(0)}`);
row("Opening with a pass phrase", (e) => e.troubles.openWithPassPhraseMs);
for (const name of ["version", "cipher", "provider", "full", "afterFull", "wrongKey", "damaged", "left"]) row(name, (e) => JSON.stringify(e.troubles[name]).replaceAll("|", "\\|"));
