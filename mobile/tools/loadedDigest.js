/**
 * What a native library puts in memory, to compare two files of it.
 *
 * The Android build takes the symbols for debugging out of the libraries that it packs, so
 * the file inside an APK is never the one that was downloaded. What is loaded does not
 * change: every byte of it is compared, with where it goes and how it is protected.
 */
const { Buffer } = require("node:buffer");
const { createHash } = require("node:crypto");

const LOAD = 1;

/** A digest of what is loaded of an ELF file, little endian, of 32 or 64 bits. */
function loadedDigest(file) {
  if (file.length < 64 || file.toString("latin1", 0, 4) !== "\x7fELF" || file[5] !== 1) throw new Error("It is not a library that a phone loads.");
  const wide = file[4] === 2;
  const number = (at) => (wide ? Number(file.readBigUInt64LE(at)) : file.readUInt32LE(at));
  const [table, size, count] = wide ? [number(32), file.readUInt16LE(54), file.readUInt16LE(56)] : [number(28), file.readUInt16LE(42), file.readUInt16LE(44)];

  // The first bytes say where the list of sections is, which is not loaded and does change.
  const plain = Buffer.from(file);
  plain.fill(0, wide ? 40 : 32, wide ? 48 : 36);
  plain.fill(0, wide ? 58 : 46, wide ? 64 : 52);

  const digest = createHash("sha256");
  let loaded = 0;
  for (let index = 0; index < count; index += 1) {
    const at = table + index * size;
    // Type, flags, addresses and sizes of each part, whatever it is.
    digest.update(plain.subarray(at, at + size));
    if (file.readUInt32LE(at) !== LOAD) continue;
    const [offset, length] = wide ? [number(at + 8), number(at + 32)] : [number(at + 4), number(at + 16)];
    if (offset + length > file.length) throw new Error("It is cut.");
    digest.update(plain.subarray(offset, offset + length));
    loaded += 1;
  }
  if (loaded === 0) throw new Error("It has nothing to load.");
  return digest.digest("hex");
}

module.exports = { loadedDigest };
