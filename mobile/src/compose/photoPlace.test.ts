import { forgetPlace, type FileBytes } from "./photoPlace";

/** A file in memory, that counts what is written to it. */
class Held implements FileBytes {
  writes = 0;
  constructor(public bytes: string) {}

  get size(): number {
    return this.bytes.length;
  }

  search(texts: readonly string[]): Promise<readonly (readonly [number, number])[]> {
    const hits: [number, number][] = [];
    texts.forEach((text, which) => {
      for (let at = this.bytes.indexOf(text); at >= 0; at = this.bytes.indexOf(text, at + 1)) hits.push([which, at]);
    });
    return Promise.resolve(hits.sort((a, b) => a[1] - b[1]));
  }

  read(at: number, length: number): Promise<string> {
    if (at < 0 || at + length > this.size) return Promise.reject(new Error("outside of the file"));
    return Promise.resolve(this.bytes.slice(at, at + length));
  }

  write(at: number, bytes: string): Promise<void> {
    this.writes += 1;
    this.bytes = this.bytes.slice(0, at) + bytes + this.bytes.slice(at + bytes.length);
    return Promise.resolve();
  }
}

const number = (value: number, length: number, little: boolean): string => {
  const bytes = Array.from({ length }, (_, index) => String.fromCharCode((value >>> (8 * index)) & 255));
  return (little ? bytes : bytes.reverse()).join("");
};

interface Field {
  readonly tag: number;
  readonly type: number;
  readonly count: number;
  /** Its value when it fits, or what is written apart. */
  readonly value: string | number;
}

const ascii = (tag: number, text: string): Field => ({ tag, type: 2, count: text.length + 1, value: `${text}\0` });

/** A TIFF with these tables: the first, the one of the photo, the one of GPS, and the one of the small picture. */
function tiff(little: boolean, { gps = true, second = false }: { readonly gps?: boolean; readonly second?: boolean } = {}): string {
  const u = (value: number, length: number): string => number(value, length, little);
  let out = (little ? "II" : "MM") + u(42, 2) + u(8, 4);
  const place = (fields: readonly Field[], next: (end: number) => number): void => {
    const start = out.length;
    let apart = "";
    const after = start + 2 + fields.length * 12 + 4;
    const rows = fields.map(({ tag, type, count, value }) => {
      if (typeof value === "number") return u(tag, 2) + u(type, 2) + u(count, 4) + (type === 3 ? u(value, 2) + "\0\0" : u(value, 4));
      if (value.length <= 4) return u(tag, 2) + u(type, 2) + u(count, 4) + value.padEnd(4, "\0");
      const at = after + apart.length;
      apart += value.length % 2 === 0 ? value : `${value}\0`;
      return u(tag, 2) + u(type, 2) + u(count, 4) + u(at, 4);
    });
    out += u(fields.length, 2) + rows.join("") + u(next(after + apart.length), 4) + apart;
  };
  const rational = (...values: readonly number[]): string => values.map((value) => u(value, 4) + u(1, 4)).join("");
  // Where each table starts is known from the sizes: written twice, the second time with them.
  const starts = { exif: 0, gps: 0, small: 0 };
  for (let turn = 0; turn < 2; turn += 1) {
    out = out.slice(0, 8);
    place(
      [
        ascii(0x010f, "Fabricante"),
        { tag: 0x0112, type: 3, count: 1, value: 6 },
        { tag: 0x8769, type: 4, count: 1, value: starts.exif },
        ...(gps ? [{ tag: 0x8825, type: 4, count: 1, value: starts.gps }] : []),
        ascii(0x9c9c, "Un comentario"),
      ],
      () => (second ? starts.small : 0),
    );
    starts.exif = out.length;
    place([ascii(0x9003, "2026:12:24 10:00:00")], () => 0);
    starts.gps = out.length;
    if (gps) {
      place(
        [
          { tag: 0, type: 1, count: 4, value: "\u0002\u0003\0\0" },
          ascii(1, "N"),
          { tag: 2, type: 5, count: 3, value: rational(41, 24, 12) },
          ascii(3, "E"),
          { tag: 4, type: 5, count: 3, value: rational(2, 10, 26) },
          ascii(0x1d, "2026:12:24"),
        ],
        () => 0,
      );
    }
    starts.small = out.length;
    if (second) place([{ tag: 0x0103, type: 3, count: 1, value: 6 }, ascii(0x0131, "Programa")], () => 0);
  }
  return out;
}

const segment = (marker: number, body: string): string => `\u00ff${String.fromCharCode(marker)}${number(body.length + 2, 2, false)}${body}`;
const PICTURE = "\u00ff\u00da\0\u0008picture\u00ff\u00d9";
const jpeg = (...segments: readonly string[]): string => `\u00ff\u00d8${segments.join("")}${PICTURE}`;
const exif = (body: string): string => segment(0xe1, `Exif\0\0${body}`);
const xmp = (body: string): string => segment(0xe1, `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:Description ${body}</x:xmpmeta>`);
const box = (type: string, body: string): string => number(body.length + 8, 4, false) + type + body;

function crc(bytes: string): string {
  let sum = -1;
  for (const char of bytes) {
    sum ^= char.charCodeAt(0);
    for (let bit = 0; bit < 8; bit += 1) sum = (sum >>> 1) ^ (sum & 1 ? 0xedb88320 : 0);
  }
  return number(~sum >>> 0, 4, false);
}
const chunk = (type: string, body: string): string => number(body.length, 4, false) + type + body + crc(type + body);
const png = (...chunks: readonly string[]): string => `\u0089PNG\r\n\u001a\n${chunk("IHDR", "0123456789abc")}${chunks.join("")}${chunk("IDAT", "picture")}${chunk("IEND", "")}`;
const webp = (body: string): string => {
  const inside = `WEBPVP8 ${number(8, 4, true)}picture\0EXIF${number(body.length, 4, true)}${body}`;
  return `RIFF${number(inside.length, 4, true)}${inside}`;
};
const heic = (body: string): string => box("ftyp", "heic\0\0\0\0mif1heic") + box("meta", "\0\0\0\0") + box("mdat", `picture${number(6, 4, false)}Exif\0\0${body}`);

const clean = async (bytes: string, type = "image/jpeg"): Promise<{ bytes: string; sure: boolean }> => {
  const file = new Held(bytes);
  const sure = await forgetPlace(file, type);
  expect(file.size).toBe(bytes.length);
  return { bytes: file.bytes, sure };
};
/** The latitude, as this file writes it. */
const LATITUDE = [true, false].map((little) => [41, 24, 12].map((value) => number(value, 4, little) + number(1, 4, little)).join(""));
const tells = (bytes: string): boolean => LATITUDE.some((one) => bytes.includes(one)) || /41,24|\+41/.test(bytes);

describe.each([true, false])("the position of a photo, little endian: %s", (little) => {
  it.each([
    ["JPEG", (body: string) => jpeg(exif(body))],
    ["HEIC", heic],
    ["WebP", webp],
    ["PNG", (body: string) => png(chunk("eXIf", body))],
  ])("goes out of a %s, and the rest stays as it was", async (_name, wrap) => {
    const before = wrap(tiff(little, { second: true }));
    expect(tells(before)).toBe(true);
    const { bytes, sure } = await clean(before);
    expect(sure).toBe(true);
    expect(tells(bytes)).toBe(false);
    expect(bytes).not.toContain("2026:12:24\0");
    // Its maker, its date, how it is turned, and the small picture behind.
    for (const kept of ["Fabricante\0", "2026:12:24 10:00:00\0", "Un comentario\0", "Programa\0", "picture"]) expect(bytes).toContain(kept);
    // Read as any program does: the first table has one field less, and the same ones otherwise.
    const at = bytes.indexOf(little ? "II*\0" : "MM\0*") + 8;
    const tag = (index: number): number => {
      const [a, b] = [bytes.charCodeAt(at + 2 + index * 12), bytes.charCodeAt(at + 3 + index * 12)];
      return little ? b * 256 + a : a * 256 + b;
    };
    expect([0, 1, 2, 3].map(tag)).toEqual([0x010f, 0x0112, 0x8769, 0x9c9c]);
    // And the table after it is still found.
    const next = bytes.slice(at + 2 + 4 * 12, at + 6 + 4 * 12);
    expect(next).toBe(before.slice(at + 2 + 5 * 12, at + 6 + 5 * 12));
    // Once more, and there is nothing to do.
    const again = new Held(bytes);
    expect(await forgetPlace(again, "image/jpeg")).toBe(true);
    expect(again.bytes).toBe(bytes);
  });
});

it("changes nothing in a photo that does not say where it was", async () => {
  for (const bytes of [jpeg(), jpeg(exif(tiff(true, { gps: false }))), heic(tiff(false, { gps: false })), png()]) {
    const file = new Held(bytes);
    expect(await forgetPlace(file, "image/jpeg")).toBe(true);
    expect(file.writes).toBe(0);
  }
});

it("finds it in the second photo of a file with two", async () => {
  const { bytes, sure } = await clean(jpeg(exif(tiff(true, { gps: false }))) + jpeg(exif(tiff(false))));
  expect([tells(bytes), sure]).toEqual([false, true]);
});

it("goes out of the text next to it too, in either way of writing it", async () => {
  const { bytes, sure } = await clean(
    jpeg(
      xmp(`exif:GPSLatitude="41,24.2N" exif:GPSLongitude='2,10.4E' tiff:Make="Fabricante" drone:GpsLatitude = "+41.40"/>`),
      xmp("><exif:GPSLatitude>41,24.2N</exif:GPSLatitude><exif:DateTimeOriginal>2026-12-24</exif:DateTimeOriginal>"),
    ),
  );
  expect(sure).toBe(true);
  expect(tells(bytes)).toBe(false);
  expect(bytes).not.toContain("10.4E");
  expect(bytes).toContain(`exif:GPSLatitude="        " exif:GPSLongitude='       ' tiff:Make="Fabricante"`);
  expect(bytes).toContain("<exif:GPSLatitude>        </exif:GPSLatitude><exif:DateTimeOriginal>2026-12-24<");
});

it("leaves the sums of a PNG right", async () => {
  const text = `XML:com.adobe.xmp\0\0\0\0\0<x exif:GPSLatitude="41,24.2N"/>`;
  const { bytes, sure } = await clean(png(chunk("iTXt", text), chunk("eXIf", tiff(false))), "image/png");
  expect([tells(bytes), sure]).toEqual([false, true]);
  expect(bytes).toContain(chunk("iTXt", text.replace("41,24.2N", " ".repeat(8))));
  const at = bytes.indexOf("eXIf");
  const body = bytes.slice(at, at + 4 + tiff(false).length);
  expect(bytes.slice(at + body.length, at + body.length + 4)).toBe(crc(body));
});

it("goes out of the clip of a photo that moves, that can still be played", async () => {
  const place = box("\u00a9xyz", "\0\u0012\u0015\u00c7+41.4034+002.1741/");
  const loci = box("loci", `\0\0\0\0\u0015\u00c7Barcelona\0${"\u0001\u0002\u0003\u0004".repeat(3)}`);
  const movie = box("ftyp", "mp42\0\0\0\0isom") + box("moov", box("udta", place + loci + box("name", "x")));
  const { bytes, sure } = await clean(jpeg(exif(tiff(true, { gps: false }))) + movie);
  expect(sure).toBe(true);
  expect(tells(bytes)).toBe(false);
  expect(bytes).not.toContain("Barcelona");
  expect(bytes).toContain(box("free", "\0".repeat(place.length - 8)) + box("free", "\0".repeat(loci.length - 8)) + box("name", "x"));
});

/** A photo whose GPS table is said to be somewhere else. */
function pointingAt(place: number): string {
  const right = tiff(true);
  const at = right.indexOf("\u0025\u0088") + 8;
  return right.slice(0, at) + number(place, 4, true) + right.slice(at + 4);
}

describe("when it cannot be sure", () => {
  it.each([
    ["the table is not one", jpeg(exif(pointingAt(9)))],
    // The table of the date, that is where the photo keeps it too.
    ["the table is another one", jpeg(exif(pointingAt(tiff(true).indexOf("\u0003\u0090") - 2)))],
    ["Exif that nobody could read", jpeg(exif("II*\0\u0008\0\0\0\u0001\0\u0001\0\u00f0\u00f0").padEnd(300, "x"))],
    ["it is compressed", png(chunk("zTXt", "Raw profile type exif\0\0..."))],
    ["it is where another system keeps it", heic(tiff(true, { gps: false })) + box("keys", "mdtacom.apple.quicktime.location.ISO6709")],
    ["it is a raw photo", tiff(true)],
  ])("says so, and does not break the photo: %s", async (_why, bytes) => {
    const file = new Held(bytes);
    expect(await forgetPlace(file, "image/x-anything")).toBe(false);
    expect(file.bytes).toBe(bytes);
  });

  it("does not touch a PNG where it cannot write the sum", async () => {
    // The position is in a piece this does not know.
    const file = new Held(png(chunk("prVt", `<x exif:GPSLatitude="41,24.2N"/>`)));
    const before = file.bytes;
    expect(await forgetPlace(file, "image/png")).toBe(false);
    expect(file.bytes).toBe(before);
  });
});

/** Tables one after the other, each naming the next, and the position in the last. */
function chain(length: number): string {
  let out = `II${number(42, 2, true)}${number(8, 4, true)}`;
  for (let index = 0; index < length; index += 1) {
    const last = index === length - 1;
    const after = out.length + 18;
    const place = last ? number(0x8825, 2, true) + number(4, 2, true) + number(1, 4, true) + number(after, 4, true) : number(0x0112, 2, true) + number(3, 2, true) + number(1, 4, true) + number(1, 4, true);
    out += number(1, 2, true) + place + number(last ? 0 : after, 4, true);
  }
  return out + tiff(true).slice(tiff(true).indexOf(`${number(6, 2, true)}\0\0`));
}

describe("a file made to pass unseen", () => {
  it("is not said to be clean when there were more tables than are looked at", async () => {
    const { sure } = await clean(jpeg(exif(chain(12))));
    expect(sure).toBe(false);
  });

  it("is not said to be clean when its text is written with two bytes for each letter", async () => {
    const wide = `<x exif:GPSLatitude="41,24.2N"/>`.split("");
    for (const text of [wide.join("\0"), `\0${wide.join("\0")}`]) expect((await clean(jpeg(segment(0xe1, text)))).sure).toBe(false);
  });

  it("is not said to be clean when there was more than could be looked at", async () => {
    const many = "loci".repeat(5000);
    const file = new Held(box("ftyp", "mp42\0\0\0\0isom") + many);
    file.search = () => Promise.resolve([]).then(() => Array.from({ length: 4096 }, (_, at) => [0, at] as const));
    expect(await forgetPlace(file, "video/mp4")).toBe(false);
  });

  it("does not keep the phone busy, nor is it changed by halves", async () => {
    // A piece of text far longer than any that says where a photo was taken.
    const huge = png(chunk("iTXt", `<x exif:GPSLatitude="41,24.2N"/>${" ".repeat(2_000_000)}`));
    // And thousands of places.
    const crowded = jpeg(xmp(`exif:GPSLatitude="41,24.2N" `.repeat(1000)));
    for (const bytes of [huge, crowded]) {
      const file = new Held(bytes);
      const longest = jest.spyOn(file, "read");
      expect(await forgetPlace(file, "image/png")).toBe(false);
      expect(file.writes).toBe(0);
      expect(Math.max(...longest.mock.calls.map(([, length]) => length))).toBeLessThan(1_100_000);
    }
  });
});

it("is not fooled by a picture whose bytes look like the start of a table", async () => {
  const noise = "II*\0\u0008\0\0\0\u00ff\u00ff____MM\0*\0\0\0\u0008\0\0\u0011\u0022\u0033\u0044:GPS\u0001 loci";
  const file = new Held(jpeg().replace("picture", noise));
  expect(await forgetPlace(file, "image/jpeg")).toBe(true);
  expect(file.writes).toBe(0);
});

/** The list of an iPhone: names in one box, and in the next the values, by the number of the name. */
const names = (...all: readonly string[]): string => box("keys", `\0\0\0\0${number(all.length, 4, false)}${all.map((name) => box("mdta", name)).join("")}`);
const values = (...all: readonly (readonly [which: number, value: string])[]): string =>
  box("ilst", all.map(([which, value]) => box(number(which, 4, false), box("data", `${number(1, 4, false)}\0\0\0\0${value}`))).join(""));
const iphone = (...inside: readonly string[]): string =>
  box("ftyp", "qt  \0\0\0\0qt  ") + box("mdat", "sound and picture") + box("moov", box("meta", box("hdlr", "mdta") + inside.join("")));
const MAKER = "com.apple.quicktime.make";
const PLACE = "com.apple.quicktime.location.ISO6709";
const HOW_SURE = "com.apple.quicktime.location.accuracy.horizontal";

describe("a video", () => {
  it("goes without the place that an iPhone writes, and with everything else where it was", async () => {
    const video = iphone(names(HOW_SURE, MAKER, PLACE), values([2, "Fabricante"], [1, "4.75"], [3, "+41.4034+002.1741+012.000/"]));
    const { bytes, sure } = await clean(video, "video/quicktime");
    expect(sure).toBe(true);
    expect(tells(bytes)).toBe(false);
    expect(bytes).not.toContain("location");
    expect(bytes).not.toContain("4.75");
    // A list that any program reads, with the maker under its number.
    expect(bytes).toBe(iphone(names("-".repeat(HOW_SURE.length), MAKER, "-".repeat(PLACE.length)), values([2, "Fabricante"], [1, "    "], [3, " ".repeat(26)])));
    const again = new Held(bytes);
    expect(await forgetPlace(again, "video/quicktime")).toBe(true);
    expect(again.writes).toBe(0);
  });

  it("goes without the one that other cameras write", async () => {
    const place = box("\u00a9xyz", "\0\u0012\u0015\u00c7+41.4034+002.1741/");
    const film = (inside: string): string => box("ftyp", "mp42\0\0\0\0isom") + box("moov", box("udta", inside + box("name", "x")));
    const { bytes, sure } = await clean(film(place), "video/mp4");
    expect(sure).toBe(true);
    expect(bytes).toBe(film(box("free", "\0".repeat(place.length - 8))));
  });

  it.each([
    ["a place for each moment, in a track of its own", box("mebx", box("keys", box("\0\0\0\u0001", box("keyd", `mdta${PLACE}`)))), 0],
    ["a list whose values are somewhere else", names(PLACE) + box("free", "") + values([1, "+41.4034+002.1741/"]), 0],
    ["more names than there are", names(PLACE).replace("\0\0\0\u0001\0\0\0", "\0\0\0\u0009\0\0\0") + values([1, "+41.4034+002.1741/"]), 0],
    ["a value that is not one", names(PLACE) + box("ilst", box("\0\0\0\u0001", box("dat4", "\0\0\0\u0001\0\0\0\0+41.4034/"))), 0],
    ["one that is understood and one that is not", names(PLACE) + values([1, "+41.4034+002.1741/"]) + PLACE, 2],
  ])("is said to tell when it may: %s", async (_what, inside, writes) => {
    const file = new Held(iphone(inside));
    expect(await forgetPlace(file, "video/quicktime")).toBe(false);
    expect(file.writes).toBe(writes);
  });

  it("is not touched for what looks like the text of a photo", async () => {
    const file = new Held(iphone("").replace("sound and picture", `II*\0\u0008\0\0\0 exif:GPSLatitude="41,24.2N"`));
    expect(await forgetPlace(file, "video/quicktime")).toBe(true);
    expect(file.writes).toBe(0);
  });
});

it("asks nothing of files that are neither photos nor videos", async () => {
  expect(await forgetPlace(new Held(box("ftyp", "mp42\0\0\0\0isom") + box("moov", "")), "video/mp4")).toBe(true);
  const pdf = new Held("%PDF-1.7 exif:GPSLatitude='1'");
  pdf.search = () => Promise.reject(new Error("not asked"));
  expect(await forgetPlace(pdf, "application/pdf")).toBe(true);
  expect(await forgetPlace(new Held(""), "image/gif")).toBe(true);
});

it("tells the photo by what it is, and not by what another app calls it", async () => {
  const { bytes, sure } = await clean(jpeg(exif(tiff(true))), "application/octet-stream");
  expect([tells(bytes), sure]).toEqual([false, true]);
});
