/** @jest-environment node */
import { loadedDigest } from "./loadedDigest";

/** The least that is an ELF file: a head, the list of its parts, one of them to load, and what is not loaded. */
function library(wide: boolean, { code = "code", symbols = "" } = {}): Buffer {
  const [head, entry] = wide ? [64, 56] : [52, 32];
  const start = head + entry;
  const file = Buffer.concat([Buffer.alloc(start), Buffer.from(code), Buffer.from(symbols)]);
  file.write("\x7fELF", 0, "latin1");
  file[4] = wide ? 2 : 1;
  file[5] = 1;
  const put = (at: number, value: number): unknown => (wide ? file.writeBigUInt64LE(BigInt(value), at) : file.writeUInt32LE(value, at));
  put(wide ? 32 : 28, head);
  // Where the sections are: it moves when the symbols go.
  put(wide ? 40 : 32, file.length);
  file.writeUInt16LE(entry, wide ? 54 : 42);
  file.writeUInt16LE(1, wide ? 56 : 44);
  file.writeUInt16LE(symbols === "" ? 3 : 5, wide ? 60 : 48);
  file.writeUInt32LE(1, head);
  put(head + (wide ? 32 : 16), start + code.length);
  return file;
}

describe.each([["32 bits", false], ["64 bits", true]] as const)("a library of %s", (_name, wide) => {
  it("is the same one without its symbols", () => {
    expect(loadedDigest(library(wide, { symbols: "names for debugging" }))).toBe(loadedDigest(library(wide)));
  });

  it("is another one with a byte changed in what is loaded, or in how", () => {
    expect(loadedDigest(library(wide, { code: "cod3" }))).not.toBe(loadedDigest(library(wide)));
    const other = library(wide);
    other.writeUInt32LE(7, wide ? 68 : 52 + 24);
    expect(loadedDigest(other)).not.toBe(loadedDigest(library(wide)));
  });

  it("is refused when it is cut, or loads nothing", () => {
    expect(() => loadedDigest(library(wide).subarray(0, -1))).toThrow();
    const empty = library(wide);
    empty.writeUInt32LE(6, wide ? 64 : 52);
    expect(() => loadedDigest(empty)).toThrow();
  });
});

it("refuses what is not a library", () => {
  expect(() => loadedDigest(Buffer.from("PK".repeat(100)))).toThrow();
});
