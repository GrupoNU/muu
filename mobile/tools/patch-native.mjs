/**
 * Changes op-sqlite, after `npm ci`, where no setting of its does it. In its code, two places:
 *
 * The library lets every connection load code from a file, by a function of SQL
 * (`load_extension`) and by one of its own. This app loads none, and a database that was
 * written by a stranger's messages is no place to have that door open.
 *
 * And in what CocoaPods reads of it: on iOS SQLCipher encrypts with Apple's own CommonCrypto, and
 * not with an OpenSSL that the pod brings compiled, without a version (docs/specs/L2-mobile-store.md §3.3).
 *
 * It only knows one version of each file. Another one stops the installation: somebody has
 * to look at it.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const library = join(root, "node_modules", "@op-engineering", "op-sqlite");

const FILES = [
  {
    file: join(library, "cpp", "OPBridge.cpp"),
    before: "b9c651c3f5156b72c3aec18cdcf33b54e78f86258f37ab4af5c0c8e1fa4db03b",
    changes: [
      [
        "#ifndef OP_SQLITE_USE_PHONE_VERSION\n  sqlite3_enable_load_extension(db, 1);\n",
        "#ifndef OP_SQLITE_USE_PHONE_VERSION\n  sqlite3_enable_load_extension(db, 0); // Muu: tools/patch-native.mjs\n",
      ],
      [
        "  int status = 0;\n  status = sqlite3_enable_load_extension(db, 1);\n",
        "  // Muu: tools/patch-native.mjs\n  throw std::runtime_error(\"[op-sqlite] This app loads no extensions\");\n  int status = 0;\n",
      ],
    ],
  },
  {
    file: join(library, "op-sqlite.podspec"),
    before: "cba9c117b2535ff5dec8abb72223e0377e47eea8d17cbae6bf120004aee5b79c",
    changes: [
      [
        '    xcconfig[:GCC_PREPROCESSOR_DEFINITIONS] += " OP_SQLITE_USE_SQLCIPHER=1 ',
        '    xcconfig[:GCC_PREPROCESSOR_DEFINITIONS] += " SQLCIPHER_CRYPTO_CC=1 OP_SQLITE_USE_SQLCIPHER=1 ',
      ],
      ['    s.dependency "OpenSSL-Universal"\n', '    s.frameworks = "Security" # Muu: tools/patch-native.mjs\n'],
    ],
  },
];

const digest = (text) => createHash("sha256").update(text).digest("hex");

for (const { file, before, changes } of FILES) {
  const text = readFileSync(file, "utf8");
  if (digest(text) === before) {
    if (process.argv.includes("--check")) throw new Error("patch-native: op-sqlite is not patched. Run `npm ci` again, with its scripts.");
    let next = text;
    for (const [from, to] of changes) {
      if (next.split(from).length !== 2) throw new Error(`patch-native: "${from.trim().split("\n")[0]}" is not there once`);
      next = next.replace(from, () => to);
    }
    writeFileSync(file, next);
  } else if (!changes.every(([from, to]) => text.includes(to) && !text.includes(from))) {
    throw new Error(`patch-native: another version of ${file}. Look at it, and change its "before".`);
  }
}
