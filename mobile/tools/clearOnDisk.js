/**
 * What an app left in clear on the disk, looked at from outside of it: none of the invented words
 * that it was given to keep, in no file, and no database that opens without a key.
 *
 *   node tools/clearOnDisk.js <the folder with everything of the app> [--control]
 *
 * With --control it first puts there what it has to find, and fails when it does not: a database
 * as the library would write it without its encryption, and a word in a file of its own.
 *
 *   node tools/clearOnDisk.js --groups "<what `simctl get_app_container <phone> <app> groups` says>"
 *
 * The folders that the app shares with its extensions: nothing of anybody in them, sealed or not by name.
 */
const { Buffer } = require("node:buffer");
const { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { join, relative, sep } = require("node:path");

/** Of the mail of tools/kept-check, that also sends the last one in a cookie. */
const WORDS = ["zanahorias", "Zanahorias", "nobody.7731", "Presupuesto de la obra", "cookie-7731"];
/** Of what goes through those folders: the address, and what tools/push-check and ShareTest make up. */
const SHARED_WORDS = ["example.com", "example.org", "Bea Duarte", "Plano corregido", "Turno del martes", "verificationCode", "Zanahorias", "huerta"];
const STORES = "Library/Application Support/mail";
/** What somebody opened is lent to the system's viewer from here, in clear and for an hour (ClearFiles.swift). */
const LENT = "Library/Caches/mail/";
const SQLITE = Buffer.from("SQLite format 3\0", "latin1");

const filesOf = (folder) =>
  readdirSync(folder, { withFileTypes: true }).flatMap((one) => {
    const path = join(folder, one.name);
    return one.isDirectory() ? filesOf(path) : one.isFile() ? [path] : [];
  });

const needlesOf = (words) => words.flatMap((word) => ["utf8", "utf16le"].map((how) => ({ word, bytes: Buffer.from(word, how) })));

const wordsIn = (file, needles) => {
  const bytes = readFileSync(file);
  return [...new Set(needles.filter((one) => bytes.includes(one.bytes)).map((one) => one.word))];
};

function startOf(file) {
  const open = openSync(file, "r");
  try {
    const start = Buffer.alloc(SQLITE.length);
    readSync(open, start, 0, start.length, 0);
    return start;
  } finally {
    closeSync(open);
  }
}

/** Each fault in a line. None is only an answer when there was something to look at, and that is a fault too. */
function clearOnDisk(root) {
  const faults = [];
  const files = filesOf(root).map((file) => ({ file, path: relative(root, file).split(sep).join("/") }));
  const needles = needlesOf(WORDS);
  const databases = files.filter(({ path }) => path.startsWith(`${STORES}/`) && path.endsWith(".db"));
  for (const name of ["mail.db", "own.db"]) {
    if (!databases.some(({ file, path }) => path.endsWith(`/${name}`) && statSync(file).size > SQLITE.length)) faults.push(`there is no ${name} to look at`);
  }
  for (const { file, path } of databases) if (startOf(file).equals(SQLITE)) faults.push(`${path} opens without a key`);
  for (const { file, path } of files) {
    if (path.startsWith(LENT)) continue;
    faults.push(...wordsIn(file, needles).map((word) => `"${word}" is in clear in ${path}`));
  }
  return faults;
}

/** `text`: a group and its folder in each line. */
function clearInGroups(text) {
  const needles = needlesOf(SHARED_WORDS);
  const folders = text.split("\n").flatMap((line) => line.trim().split(/\t/).slice(1));
  const faults = folders.length === 0 ? ["there are no groups to look at"] : [];
  for (const folder of folders) {
    const files = filesOf(folder).filter((file) => !file.split(sep).at(-1).startsWith(".com.apple."));
    if (files.length === 0) faults.push(`there is nothing to look at in ${folder}`);
    for (const file of files) faults.push(...wordsIn(file, needles).map((word) => `"${word}" is in clear in ${relative(folder, file).split(sep).join("/")}`));
  }
  return faults;
}

/** What has to be found, found. */
function control(root) {
  const { DatabaseSync } = require("node:sqlite");
  const folder = join(root, STORES, "control", "a");
  mkdirSync(folder, { recursive: true });
  try {
    const database = new DatabaseSync(join(folder, "mail.db"));
    database.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('Zanahorias, tomates')");
    database.close();
    writeFileSync(join(root, STORES, "control", "word"), Buffer.from("nobody.7731", "utf16le"));
    const faults = clearOnDisk(root);
    return [`${STORES}/control/a/mail.db opens without a key`, `"Zanahorias" is in clear in ${STORES}/control/a/mail.db`, `"nobody.7731" is in clear in ${STORES}/control/word`].filter((one) => !faults.includes(one));
  } finally {
    rmSync(join(root, STORES, "control"), { recursive: true, force: true });
  }
}

module.exports = { clearInGroups, clearOnDisk, control };

if (require.main === module) {
  const [root = "", option] = process.argv.slice(2);
  if (root === "--groups") {
    const faults = clearInGroups(option ?? "");
    console.log(faults.length === 0 ? "Nothing in clear in the groups." : faults.join("\n"));
    process.exit(faults.length === 0 ? 0 : 1);
  }
  const missed = option === "--control" ? control(root).map((one) => `not found, and it was there: ${one}`) : [];
  const faults = [...missed, ...clearOnDisk(root)];
  console.log(faults.length === 0 ? `Nothing in clear in ${filesOf(root).length} files.` : faults.join("\n"));
  process.exit(faults.length === 0 ? 0 : 1);
}
