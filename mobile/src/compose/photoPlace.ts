/**
 * Takes out of a photo where it was taken, and nothing else.
 *
 * What this changes is our copy, never the person's file. No byte moves: the
 * position is overwritten where it is, so the picture, its orientation, its date
 * and whatever hangs from it (a small version, a second image, a clip) stay as they
 * were, at the same place. It is the way Android itself hides the position from an
 * app that may not know it. Decoding and saving the picture again would lose
 * quality, and libraries that rewrite these fields drop the ones they do not know.
 *
 * Three places can hold it, whatever the format of the file:
 *
 *   - Exif, which is a TIFF inside the file (JPEG, HEIC, PNG and WebP all carry the
 *     same one): its table of GPS fields.
 *   - XMP, a text: its GPS fields.
 *   - A video, or the clip of a photo that moves: two kinds of box of an MP4, and the
 *     list of names and values where an iPhone writes it.
 *
 * They are looked for in the whole file, and not where each format says they are.
 * A file has several of them, in places that only some phones use, and one that is
 * missed goes out with the message. What is found is checked before it is touched.
 *
 * Everything here is a string with one character for each byte.
 */

/** Our copy of a file, read and written in place (modules/muu-write). */
export interface FileBytes {
  readonly size: number;
  /** Where each of these is, as [which, where] pairs, in order. No more than {@link MOST_HITS}. */
  search(texts: readonly string[]): Promise<readonly (readonly [number, number])[]>;
  read(at: number, length: number): Promise<string>;
  write(at: number, bytes: string): Promise<void>;
}

export const MOST_HITS = 4096;
const MOST_CHANGES = 256;

const LITTLE = "II*\0";
const BIG = "MM\0*";
/** As in `exif:GPSLatitude` and `drone:GpsLatitude`, whatever is before the colon. */
const XMP = [":GPS", ":Gps"];
const CLIP = ["\u00a9xyz", "loci"];
/** Compressed, with two bytes for each letter, or in another shape that this does not change. */
const OUT_OF_REACH = ["G\0P\0S", "Raw profile type", "XML:com.adobe.xmp\0\u0001", "rdf+xml\0deflate"];
/** The names of an iPhone's list, `com.apple.quicktime.location.ISO6709` and others, and the box they are in. */
const NAMED = "quicktime.location";
const NAMES = "keys";
const CHUNKS = ["eXIf", "iTXt", "tEXt"];
const TEXTS = [LITTLE, BIG, ...XMP, ...CLIP, NAMES, NAMED, ...OUT_OF_REACH, ...CHUNKS];

const PNG = "\u0089PNG\r\n\u001a\n";
const HEIF = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "avif", "avis"]);
/** Images that have no place for a position. */
const PLAIN = /^image\/(?:gif|bmp|x-ms-bmp|svg\+xml|x-icon|vnd\.microsoft\.icon)$/;

type Format = "png" | "image" | "video" | "unknown" | undefined;

function formatOf(head: string, type: string): Format {
  if (head.startsWith("\u00ff\u00d8\u00ff")) return "image";
  if (head.startsWith(PNG)) return "png";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image";
  if (head.slice(4, 8) === "ftyp") {
    const brands = [head.slice(8, 12), ...(head.slice(16, Math.min(head.length, unsigned(head, 0, 4))).match(/[^]{4}/g) ?? [])];
    return brands.some((brand) => HEIF.has(brand)) ? "image" : "video";
  }
  if (type.startsWith("video/")) return "video";
  return type.startsWith("image/") && !PLAIN.test(type) ? "unknown" : undefined;
}

/** True when the file says nothing any more of where it was made. Its size does not change. */
export async function forgetPlace(file: FileBytes, type: string): Promise<boolean> {
  const format = formatOf(await file.read(0, Math.min(64, file.size)), type);
  if (format === undefined) return true;
  // A raw photo, or something newer than this.
  if (format === "unknown") return false;
  const hits = await file.search(TEXTS);
  const at = (text: string): readonly number[] => {
    const which = TEXTS.indexOf(text);
    return hits.flatMap(([one, where]) => (one === which ? [where] : []));
  };
  // There may be more that is not here.
  if (hits.length >= MOST_HITS) return false;

  const plan = new Plan(file);
  for (const where of at(NAMES)) await named(plan, where);
  if (format === "video") {
    // In so many bytes there are tables and texts by chance: here only its own boxes are touched.
    for (const where of CLIP.flatMap(at)) await clip(plan, where);
    if (![...CLIP, NAMED].flatMap(at).every((where) => plan.reaches(where))) plan.whole = false;
    if (plan.changes.length > MOST_CHANGES) return false;
    await plan.carryOut();
    return plan.whole;
  }
  for (const where of [...at(LITTLE), ...at(BIG)]) await exif(plan, where);
  for (const where of XMP.flatMap(at)) await xmp(plan, where);
  for (const where of CLIP.flatMap(at)) await clip(plan, where);
  if (OUT_OF_REACH.some((text) => at(text).length > 0) || !at(NAMED).every((where) => plan.reaches(where))) plan.whole = false;
  // No photo has so many. It is not worth keeping the phone busy.
  if (plan.changes.length > MOST_CHANGES) return false;
  if (format === "png") await seal(plan, CHUNKS.flatMap(at).sort((a, b) => a - b));
  await plan.carryOut();
  return plan.whole;
}

/** What is going to be written, known in full before the first byte is. */
class Plan {
  /** Nothing was left as it was for not being understood. */
  whole = true;
  readonly changes: { readonly at: number; readonly bytes: string }[] = [];

  constructor(readonly file: FileBytes) {}

  /** As it will be. Undefined past the end. */
  async read(at: number, length: number): Promise<string | undefined> {
    if (at < 0 || length < 0 || at + length > this.file.size) return undefined;
    let bytes = await this.file.read(at, length);
    for (const change of this.changes) {
      const from = Math.max(at, change.at);
      const to = Math.min(at + length, change.at + change.bytes.length);
      if (from < to) bytes = bytes.slice(0, from - at) + change.bytes.slice(from - change.at, to - change.at) + bytes.slice(to - at);
    }
    return bytes;
  }

  write(at: number, bytes: string): void {
    this.changes.push({ at, bytes });
  }

  /** Whether what is there will be another thing. */
  reaches(where: number): boolean {
    return this.changes.some(({ at, bytes }) => at <= where && where < at + bytes.length);
  }

  /** In the order they were planned: what holds a position goes before what points to it. */
  async carryOut(): Promise<void> {
    for (const { at, bytes } of this.changes) await this.file.write(at, bytes);
  }
}

const zeros = (length: number): string => "\0".repeat(length);

function unsigned(bytes: string, at: number, length: number, little = false): number {
  let value = 0;
  for (let index = 0; index < length; index += 1) value = value * 256 + bytes.charCodeAt(at + (little ? length - 1 - index : index));
  return value;
}

function written(value: number, length: number, little: boolean): string {
  const bytes = Array.from({ length }, (_, index) => String.fromCharCode(Math.floor(value / 256 ** index) % 256));
  return (little ? bytes : bytes.reverse()).join("");
}

// ---------------------------------------------------------------------------
// Exif (CIPA DC-008), which is a TIFF 6.0
// ---------------------------------------------------------------------------

const GPS_TABLE = 0x8825;
const EXIF_TABLE = 0x8769;
const ENTRY = 12;
/** By type, the bytes of one value. The last is UTF-8, of Exif 3.0. */
const SIZES: Readonly<Record<number, number>> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 129: 1 };
const MOST_ENTRIES = 400;
/** The longest is a text, the name of the method: far less than this. */
const MOST_VALUE = 4096;
const MOST_TABLES = 8;

interface Table {
  readonly at: number;
  readonly entries: readonly { readonly tag: number; readonly type: number; readonly bytes: string }[];
  /** Where the next table is, as it is written. */
  readonly next: string;
}

/** Undefined for what is not a table. */
async function tableAt(plan: Plan, at: number, little: boolean): Promise<Table | undefined> {
  const head = await plan.read(at, 2);
  const count = head === undefined ? 0 : unsigned(head, 0, 2, little);
  if (count > MOST_ENTRIES) return undefined;
  const body = await plan.read(at + 2, count * ENTRY + 4);
  if (head === undefined || body === undefined) return undefined;
  const entries = Array.from({ length: count }, (_, index) => {
    const bytes = body.slice(index * ENTRY, (index + 1) * ENTRY);
    return { tag: unsigned(bytes, 0, 2, little), type: unsigned(bytes, 2, 2, little), bytes };
  });
  return entries.every(({ type }) => type in SIZES) ? { at, entries, next: body.slice(count * ENTRY) } : undefined;
}

async function exif(plan: Plan, start: number): Promise<void> {
  const head = await plan.read(start, 8);
  if (head === undefined) return;
  const little = head.startsWith("I");
  const number = (bytes: string, at = 0): number => unsigned(bytes, at, 4, little);
  const before = (await plan.read(start - 6, 6)) ?? "";
  // Four bytes of a picture can be these by chance. After this mark, they are not.
  const marked = before === "Exif\0\0" || before.endsWith("eXIf");

  const waiting = [number(head, 4)];
  const seen = new Set<number>();
  while (waiting.length > 0) {
    const offset = waiting.shift() ?? 0;
    if (offset < 8 || seen.has(offset)) continue;
    if (seen.size === MOST_TABLES) {
      plan.whole = false;
      return;
    }
    seen.add(offset);
    const table = await tableAt(plan, start + offset, little);
    if (table === undefined) {
      // The first one, or one that a real one points to.
      if (marked || seen.size > 1) plan.whole = false;
      continue;
    }
    if (table.entries.length === 0 && !marked) continue;
    waiting.push(number(table.next), ...table.entries.filter(({ tag }) => tag === EXIF_TABLE).map(({ bytes }) => number(bytes, 8)));
    const places = table.entries.filter(({ tag }) => tag === GPS_TABLE);
    if (places.length === 0) continue;
    for (const { bytes } of places) {
      if (!(await blank(plan, start, number(bytes, 8), little))) {
        plan.whole = false;
        return;
      }
    }
    // The pointers to it too, closing the gap: the next table is named right after.
    const kept = table.entries.filter(({ tag }) => tag !== GPS_TABLE);
    plan.write(table.at, written(kept.length, 2, little) + kept.map(({ bytes }) => bytes).join("") + table.next + zeros(places.length * ENTRY));
  }
}

/** The values, and then the table that says where they are. False, and nothing planned, when it is not one. */
async function blank(plan: Plan, start: number, offset: number, little: boolean): Promise<boolean> {
  const table = await tableAt(plan, start + offset, little);
  // Exif has 32 of these fields.
  if (table === undefined || table.entries.some(({ tag }) => tag > 0x1f)) return false;
  const values: { at: number; length: number }[] = [];
  for (const { type, bytes } of table.entries) {
    const length = (SIZES[type] ?? 0) * unsigned(bytes, 4, 4, little);
    // Up to four bytes it is in the table itself.
    if (length <= 4) continue;
    const at = start + unsigned(bytes, 8, 4, little);
    if (length > MOST_VALUE || at < start + 8 || at + length > plan.file.size) return false;
    values.push({ at, length });
  }
  for (const { at, length } of values) plan.write(at, zeros(length));
  plan.write(table.at, zeros(2 + table.entries.length * ENTRY + 4));
  return true;
}

// ---------------------------------------------------------------------------
// XMP (ISO 16684), as an attribute or as an element
// ---------------------------------------------------------------------------

const MOST_TEXT = 512;

async function xmp(plan: Plan, where: number): Promise<void> {
  const from = Math.max(0, where - 40);
  // As it was: nothing that is planned changes a name.
  const before = await plan.file.read(from, where - from);
  const after = await plan.file.read(where, Math.min(MOST_TEXT, plan.file.size - where));
  const name = /^:G(?:PS|ps)[A-Za-z]{1,40}/.exec(after)?.[0];
  if (name === undefined || /<\/[\w.-]+$/.test(before)) return;
  const rest = after.slice(name.length);
  const shape = /<[\w.-]+$/.test(before) ? /^(\s*>)([^<]*)</ : /^(\s*=\s*")([^"]*)"|^(\s*=\s*')([^']*)'/;
  const found = shape.exec(rest);
  if (found === null) {
    // An element that holds others, or is longer than any position.
    if (/^\s*(?:=|>|\w+\S*=)/.test(rest)) plan.whole = false;
    return;
  }
  const lead = found[1] ?? found[3] ?? "";
  const value = found[2] ?? found[4] ?? "";
  if (value !== "") plan.write(where + name.length + lead.length, " ".repeat(value.length));
}

// ---------------------------------------------------------------------------
// A video, and the clip of a moving photo (ISO 14496-12; 3GPP TS 26.244 §8.10)
// ---------------------------------------------------------------------------

/** The box becomes a free one, which every reader skips, with nothing in it. */
async function clip(plan: Plan, where: number): Promise<void> {
  const head = await plan.read(where - 4, 16);
  if (head === undefined) return;
  const size = unsigned(head, 0, 4);
  // "+40.6892-074.0445/", after its length and language; or its version, that is 0.
  const real = head.slice(4, 8) === "loci" ? head.slice(8, 12) === zeros(4) : /^[+-]\d/.test(head.slice(12));
  if (!real || size < 16 || size > MOST_TEXT || where - 4 + size > plan.file.size) return;
  plan.write(where + 4, zeros(size - 8));
  plan.write(where, "free");
}

const MOST_NAMES = 64 * 1024;
const MOST_LIST = 1024 * 1024;

/**
 * A list as QuickTime writes one: a box with the names, one after the other, and next to it a box
 * with the values, each under the number of its name. Of the ones that say where, nothing stays of
 * the value nor of the name, and the boxes are as long as they were. What is not such a list is not
 * touched, and whoever called sees that its names are still there.
 */
async function named(plan: Plan, where: number): Promise<void> {
  const start = where - 4;
  const size = unsigned((await plan.read(start, 4)) ?? "", 0, 4);
  if (!(size >= 16 && size <= MOST_NAMES)) return;
  const names = await plan.read(start, size);
  if (names?.slice(8, 12) !== zeros(4)) return;
  const found = new Map<number, { readonly at: number; readonly length: number }>();
  let at = 16;
  for (let number = 1; number <= unsigned(names, 12, 4); number += 1) {
    const length = at + 8 <= size ? unsigned(names, at, 4) : 0;
    if (length < 8 || at + length > size) return;
    // After its length and the kind of name that it is.
    if (names.slice(at + 8, at + length).includes(NAMED)) found.set(number, { at: start + at + 8, length: length - 8 });
    at += length;
  }
  if (found.size === 0) return;

  const list = start + size;
  const head = (await plan.read(list, 8)) ?? "";
  const whole = head.slice(4) === "ilst" ? unsigned(head, 0, 4) : 0;
  const values = whole >= 8 && whole <= MOST_LIST ? await plan.read(list, whole) : undefined;
  if (values === undefined) return;
  const blanks: { readonly at: number; readonly length: number }[] = [];
  for (let item = 8; item < whole; ) {
    const length = item + 8 <= whole ? unsigned(values, item, 4) : 0;
    if (length < 8 || item + length > whole) return;
    if (found.has(unsigned(values, item + 4, 4))) {
      // One value, after its length, "data", its kind and its language.
      if (length < 24 || values.slice(item + 12, item + 16) !== "data" || unsigned(values, item + 8, 4) !== length - 8) return;
      blanks.push({ at: list + item + 24, length: length - 24 });
    }
    item += length;
  }
  for (const { at: place, length } of blanks) if (length > 0) plan.write(place, " ".repeat(length));
  for (const { at: place, length } of found.values()) plan.write(place, "-".repeat(length));
}

// ---------------------------------------------------------------------------
// PNG: each piece carries a sum of its bytes
// ---------------------------------------------------------------------------

/** The longest whose sum is worth making again: Exif is up to 64 KB, and XMP is seldom more. */
const MOST_CHUNK = 1024 * 1024;

/** Writes the sums again. What changed outside of a known piece is not changed after all. */
async function seal(plan: Plan, chunks: readonly number[]): Promise<void> {
  const touched = new Map<number, number>();
  const outside = [];
  for (const change of plan.changes) {
    const at = chunks.filter((one) => one < change.at).pop();
    const length = at === undefined ? undefined : await plan.read(at - 4, 4);
    const end = at === undefined || length === undefined ? 0 : at + 4 + unsigned(length, 0, 4);
    if (at === undefined || change.at + change.bytes.length > end || end + 4 > plan.file.size || end - at > MOST_CHUNK) outside.push(change);
    else touched.set(at, end);
  }
  if (outside.length > 0) {
    plan.changes.length = 0;
    plan.whole = false;
    return;
  }
  for (const [at, end] of touched) plan.write(end, written(crc32((await plan.read(at, end - at)) ?? ""), 4, false));
}

/** For each byte, what it does to the sum. */
const CRC = Uint32Array.from({ length: 256 }, (_, byte) => {
  let sum = byte;
  for (let bit = 0; bit < 8; bit += 1) sum = (sum >>> 1) ^ (sum & 1 ? 0xedb88320 : 0);
  return sum;
});

function crc32(bytes: string): number {
  let sum = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) sum = (sum >>> 8) ^ (CRC[(sum ^ bytes.charCodeAt(index)) & 255] ?? 0);
  return (sum ^ 0xffffffff) >>> 0;
}
