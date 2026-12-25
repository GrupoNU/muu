/**
 * Changes two places of op-sqlite's native code, after `npm ci`. No setting of its does it.
 *
 * The library lets every connection load code from a file, by a function of SQL
 * (`load_extension`) and by one of its own. This app loads none, and a database that was
 * written by a stranger's messages is no place to have that door open.
 *
 * It only knows one version of the file. Another one stops the installation: somebody has
 * to look at it.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const file = join(root, "node_modules", "@op-engineering", "op-sqlite", "cpp", "OPBridge.cpp");
const BEFORE = "b9c651c3f5156b72c3aec18cdcf33b54e78f86258f37ab4af5c0c8e1fa4db03b";

const digest = (text) => createHash("sha256").update(text).digest("hex");
const CHANGES = [
  [
    "#ifndef OP_SQLITE_USE_PHONE_VERSION\n  sqlite3_enable_load_extension(db, 1);\n",
    "#ifndef OP_SQLITE_USE_PHONE_VERSION\n  sqlite3_enable_load_extension(db, 0); // Muu: tools/patch-native.mjs\n",
  ],
  [
    "  int status = 0;\n  status = sqlite3_enable_load_extension(db, 1);\n",
    "  // Muu: tools/patch-native.mjs\n  throw std::runtime_error(\"[op-sqlite] This app loads no extensions\");\n  int status = 0;\n",
  ],
];

const patched = (text) => {
  let next = text;
  for (const [from, to] of CHANGES) {
    if (next.split(from).length !== 2) throw new Error(`patch-native: "${from.trim().split("\n")[0]}" is not there once`);
    next = next.replace(from, () => to);
  }
  return next;
};

const text = readFileSync(file, "utf8");
if (digest(text) === BEFORE) {
  if (process.argv.includes("--check")) throw new Error("patch-native: op-sqlite is not patched. Run `npm ci` again, with its scripts.");
  writeFileSync(file, patched(text));
} else if (!CHANGES.every(([from, to]) => text.includes(to) && !text.includes(from))) {
  throw new Error(`patch-native: another version of ${file}. Look at it, and change BEFORE.`);
}
