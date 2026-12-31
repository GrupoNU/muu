/**
 * Breaks the rules of the folders one at a time, where somebody's writing could be lost
 * or an order not obeyed, and expects a test to notice each one.
 *
 *   node modules/muu-store/jvm-test/mutate.mjs [--match key | --match SealedFiles]
 *
 * `GRADLE` says how to call Gradle. Default: gradle.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const sources = resolve(here, "../android/src/main/java/expo/modules/muustore/folder");
const { values } = parseArgs({ options: { match: { type: "string", default: "" } } });

const MUTATIONS = {
  "one look at the Keystore is enough": ["if (first is Opened.Open) return first", "return first"],
  "a failure nobody understands is a lost key": ["unknown?.let { throw it }", ""],
  "a second copy of the keys that stays behind": ["if (unknown == null &&", "if (false &&"],
  "one copy of the keys": ["for (file in listOf(KEYS, SECOND)) {\n      disk.write", "for (file in listOf(KEYS)) {\n      disk.write"],
  "another key for writing that had one": [`if (holdsWriting("$name/\${folderOf(id)}")) throw`, "if (false) throw"],
  "keys given for another address": ["if (!it.address.equals(address, ignoreCase = true)) throw", "if (false) throw"],
  "an account set aside that keeps its keys in use": ["if (keys.account(id) != null) writeKeys", "if (false) writeKeys"],
  "only own.db is writing": ["any { !isCopy(it) &&", `any { it == "own.db" &&`],
  "files being attached are not writing": ["disk.list(\"$folder/$it\").isEmpty())", "true)"],
  "a store without a record is erased": ["if (!storeHoldsWriting(name)) {", "if (true) {"],
  "an account that is not listed is erased": ["if (!holdsWriting(folder)) {", "if (true) {"],
  "what was set aside is tidied away": ["if (!storeHoldsWriting(folder)) {", "if (true) {"],
  "the copy waits with the writing": ["    eraseCopies(name)\n", ""],
  "an account set aside without what opens it": ["    writeKeys(target, name, Keys(keys.server, keys.address, listOfNotNull(keys.account(id))))\n", ""],
  "an account set aside with the keys of the others": ["listOfNotNull(keys.account(id))", "keys.accounts"],
  "an account set aside without knowing if it opens": [`?: throw IOException("The store does not open")`, "?: Keys(\"\", \"\", emptyList())"],
  "what opens it is not on the disk before it moves": ["    disk.sync(target)\n    disk.sync(ASIDE)\n    disk.rename", "    disk.rename"],
  "tidying takes the key of what was set aside": ["stores() + aside +", "stores() +"],
  "tidying keys without knowing what is needed": [`if ("" in aside) return`, ""],
  "tidying keys without the folder": [`if (!disk.exists("")) return\n    val aside`, "val aside"],
  "erasing what is not a name": ["  fun carryOut(targets: Targets): Boolean {\n    checkAll(targets)\n", "  fun carryOut(targets: Targets): Boolean {\n"],
  "an order with what is not a name": ["    checkAll(targets)\n    val id", "    val id"],
  "an order that is not on the disk when it begins": ["    disk.sync(ERASE)\n    disk.sync(\"\")\n    return id", "    return id"],
  "folders first and keys after": ["for (key in keys) attempt { hardware.delete(key) }\n", ""],
  "an order that takes a key that is needed": [".distinct() - others.toSet()", ".distinct()"],
  "an order that guesses which key is needed": [`if ("" in others) emptyList() else`, ""],
  "an order for any server": ["${server.lowercase()}\\n", ""],
  "an order for any address": ["\\n${address.lowercase()}", ""],
  "an order that knows one folder": ["(it !in others && isOf(it, server, address))", "false"],
  "an order that does not reach what was set aside": [", asidesOf(server, address))", ", emptyList())"],
  "an order that reaches the store of another sign-in": ["it !in others && ", ""],
  "a store that opens while it is being erased": ["if (orders().any { name in it.targets.stores }) return Opened.Erasing", ""],
  "setting aside what has to be erased": ["!disk.exists(name) || orders().any { name in it.targets.stores }", "!disk.exists(name)"],
  "an order that is over without looking": ["      isGone(targets, keys)\n", "      true\n"],
  "a store over a key that is there": ["disk.exists(name) || hardware.has(name)", "disk.exists(name)"],
  "erased, said without knowing": ["catch (_: Exception) {\n      false", "catch (_: Exception) {\n      true"],
  "an order that is over without what could not be found": ["|| !order.whole", ""],
  "orders all done, without what could not be found": ["&& it.whole", ""],
  "an order that reaches what came after it": [`.filter { long(about(it), "since") <= made }`, ""],
  "orders that wait for somebody to ask": ["orders().map { carryOut(it.targets) && it.whole }.all { it }", "true"],
  "a reserve that counts as writing": ["file == RESERVE || ", ""],
  "a reserve that brings an account back": [`if (!disk.exists(folder) || disk.exists("$folder/$RESERVE")) return`, `disk.makeFolder(folder)`],
  "room for the copy out of the reserve of what somebody writes": ["if (name != null && id != null) {", "for (id in accountsIn(\"one\")) { val name = \"one\""],
  "room made of what somebody attached": [`give("$store/$account/$FILES")`, `give("$store/$account/$OUTGOING")`],
};
/** The same, of the files that messages bring: opened by whoever should not, or changed without anybody knowing. */
const SEALED = {
  "a cut file passes for a whole one": ["number == count - 1)", "false)"],
  "the last block is like any other": ["if (last) 1 else 0", "0"],
  "one file in the place of another": [" + about.toByteArray()", ""],
  "blocks in any order": ["putInt(8, number)", "putInt(8, 0)"],
  "the same key for every file": ["doFinal(salt)", "doFinal(ByteArray(SALT))"],
  "a block that is sealed twice": ["if (it.length() != placeOf(number)) {", "if (false) {"],
  "an erased account that comes back": ["!folder.mkdir()", "!folder.mkdirs()"],
  "an empty file that stays": ["if (it.length() == 0L) file.delete()", ""],
  "a link to another place": ["if (folder.canonicalFile != folder) throw", "if (false) throw"],
  "a name that leaves the folder": ["if (!NAME.matches(name)) throw", "if (false) throw"],
  "any folder of the phone": ["folder.parentFile?.parentFile != root.canonicalFile", "false"],
  "what was set aside": [`folder.parentFile!!.name.startsWith(".")`, "false"],
};

const work = join(here, "build", "mutants");

/** The tests that fail with these sources. */
function failing(name, folder) {
  const { status, stdout, stderr } = spawnSync(process.env.GRADLE ?? "gradle", ["-p", here, "test", "--console=plain", `-Psources=${folder}`], {
    encoding: "utf8", shell: process.platform === "win32", maxBuffer: 1 << 28,
  });
  const failed = [...stdout.matchAll(/^(?:StoreFolders|SealedFiles)Test > (.+) FAILED/gm)].map(([, test]) => test);
  if (status !== 0 && failed.length === 0) throw new Error(`${name}: it does not build\n${stdout}\n${stderr}`);
  return failed;
}

// With a test that always fails, everything would seem to be caught.
const before = failing("unchanged", sources);
if (before.length > 0) throw new Error(`It fails with nothing changed: ${before.join(", ")}`);

let survived = 0;
const all = [
  ...Object.entries(MUTATIONS).map(([name, change]) => [name, change, "StoreFolders.kt"]),
  ...Object.entries(SEALED).map(([name, change]) => [name, change, "SealedFiles.kt"]),
];
for (const [name, [from, to], source] of all.filter(([name, , source]) => `${source} ${name}`.includes(values.match))) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(dirname(work), { recursive: true });
  cpSync(sources, work, { recursive: true });
  const file = join(work, source);
  const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  if (!text.includes(from)) throw new Error(`There is no "${from}" to change any more.`);
  writeFileSync(file, text.replace(from, () => to));
  const failed = failing(name, work);
  if (failed.length === 0) survived += 1;
  console.log(`${failed.length === 0 ? "SURVIVED" : "caught  "} ${name}${failed.map((test) => `\n           ${test}`).join("")}`);
}
process.exit(survived === 0 ? 0 : 1);
