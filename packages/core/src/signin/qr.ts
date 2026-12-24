/**
 * A QR code (ISO/IEC 18004), as far as adding a phone needs one: text as bytes, error
 * correction level M, up to version 10 (213 bytes).
 *
 * Written here and not taken from a package because it draws a secret: whatever draws
 * it could send it away. The test compares it with codes made by another program.
 */

/** Rows of modules; true is dark. The quiet zone around it is for whoever draws it. */
export type QrMatrix = readonly (readonly boolean[])[];

const MAX_VERSION = 10;
/** Error correction codewords per block, and blocks, at level M; index is version - 1. */
const EC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26] as const;
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5] as const;

/** Makes the code of a text, or throws if it does not fit. A mask is for tests. */
export function encodeQr(text: string, mask?: number): QrMatrix {
  const bytes = utf8(text);
  let version = 1;
  while (version <= MAX_VERSION && bytes.length > capacity(version)) version += 1;
  if (version > MAX_VERSION) throw new RangeError("the text is too long for a QR code");
  const codewords = interleave(dataCodewords(bytes, version), version);

  const masks = mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask];
  let best: boolean[][] | undefined;
  let bestPenalty = Infinity;
  for (const m of masks) {
    const grid = draw(codewords, version, m);
    const p = masks.length === 1 ? 0 : penalty(grid);
    if (p < bestPenalty) [best, bestPenalty] = [grid, p];
  }
  return best ?? [];
}

function utf8(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

const at = <T>(list: readonly T[], i: number): T => {
  const v = list[i];
  if (v === undefined) throw new RangeError(`no element ${String(i)}`);
  return v;
};

/** Modules that carry data and error correction, in bytes. */
function totalCodewords(version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    bits -= (25 * align - 10) * align - 55;
    if (version >= 7) bits -= 36;
  }
  return Math.floor(bits / 8);
}

const dataCount = (version: number): number =>
  totalCodewords(version) - at(EC_PER_BLOCK, version - 1) * at(BLOCKS, version - 1);

const lengthBits = (version: number): number => (version < 10 ? 8 : 16);

/** Bytes of text that fit: what is left after the mode and the length. */
const capacity = (version: number): number =>
  Math.floor((dataCount(version) * 8 - 4 - lengthBits(version)) / 8);

function dataCodewords(bytes: readonly number[], version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1);
  };
  const room = dataCount(version) * 8;
  push(4, 4); // byte mode
  push(bytes.length, lengthBits(version));
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, room - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) push(pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    out.push(bits.slice(i, i + 8).reduce((n, bit) => (n << 1) | bit, 0));
  }
  return out;
}

/** Multiplies in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >> 7) * 0x11d);
    if (((y >> i) & 1) === 1) z ^= x;
  }
  return z;
}

/** The Reed-Solomon remainder of a block. */
function correction(data: readonly number[], degree: number): number[] {
  const divisor: number[] = Array<number>(degree - 1).fill(0).concat(1);
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      divisor[j] = multiply(at(divisor, j), root) ^ (j + 1 < degree ? at(divisor, j + 1) : 0);
    }
    root = multiply(root, 2);
  }
  const rest: number[] = Array<number>(degree).fill(0);
  for (const b of data) {
    const factor = b ^ at(rest, 0);
    rest.shift();
    rest.push(0);
    divisor.forEach((d, i) => {
      rest[i] = at(rest, i) ^ multiply(d, factor);
    });
  }
  return rest;
}

function interleave(data: readonly number[], version: number): number[] {
  const count = at(BLOCKS, version - 1);
  const ec = at(EC_PER_BLOCK, version - 1);
  const total = totalCodewords(version);
  const short = Math.floor(total / count) - ec;
  const shortBlocks = count - (total % count);
  const blocks: { data: readonly number[]; ec: number[] }[] = [];
  for (let i = 0, from = 0; i < count; i += 1) {
    const part = data.slice(from, from + short + (i < shortBlocks ? 0 : 1));
    from += part.length;
    blocks.push({ data: part, ec: correction(part, ec) });
  }
  const out: number[] = [];
  for (let i = 0; i <= short; i += 1) {
    for (const b of blocks) if (i < b.data.length) out.push(at(b.data, i));
  }
  for (let i = 0; i < ec; i += 1) for (const b of blocks) out.push(at(b.ec, i));
  return out;
}

function draw(codewords: readonly number[], version: number, mask: number): boolean[][] {
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  /** Modules that are not data: the mask leaves them alone. */
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean): void => {
    at(grid, y)[x] = dark;
    at(fixed, y)[x] = true;
  };

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  const centers = alignment(version);
  const last = centers.length - 1;
  centers.forEach((cx, i) => {
    centers.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    });
  });
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  format(set, size, mask);

  // The data goes up and down in pairs of columns, from the right.
  let bit = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      for (const x of [right, right - 1]) {
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (at(at(fixed, y), x)) continue;
        const word = codewords[bit >> 3] ?? 0;
        const dark = ((word >> (7 - (bit & 7))) & 1) === 1;
        at(grid, y)[x] = dark !== masked(mask, x, y);
        bit += 1;
      }
    }
  }
  return grid;
}

function alignment(version: number): readonly number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const out = [6];
  for (let i = count - 2, pos = version * 4 + 10; i >= 0; i -= 1, pos -= step) out.splice(1, 0, pos);
  return out;
}

/** The format: level M (00) and the mask, with their own error correction. */
function format(set: (x: number, y: number, dark: boolean) => void, size: number, mask: number): void {
  let rest = mask;
  for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >> 9) * 0x537);
  const bits = ((mask << 10) | rest) ^ 0x5412;
  const dark = (i: number): boolean => ((bits >> i) & 1) === 1;
  for (let i = 0; i <= 5; i += 1) set(8, i, dark(i));
  set(8, 7, dark(6));
  set(8, 8, dark(7));
  set(7, 8, dark(8));
  for (let i = 9; i < 15; i += 1) set(14 - i, 8, dark(i));
  for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, dark(i));
  for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, dark(i));
  set(8, size - 8, true);
}

function masked(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

/** How hard a code is to read (§7.8.3): the mask with the least is used. */
function penalty(grid: readonly (readonly boolean[])[]): number {
  const size = grid.length;
  let total = 0;
  let dark = 0;
  const finder = [true, false, true, true, true, false, true];
  const lines = [grid, grid.map((_, x) => grid.map((row) => at(row, x)))];
  for (const rows of lines) {
    for (const row of rows) {
      let run = 1;
      for (let i = 1; i <= size; i += 1) {
        if (i < size && row[i] === row[i - 1]) {
          run += 1;
          continue;
        }
        if (run >= 5) total += run - 2;
        run = 1;
      }
      for (let i = 0; i + 7 <= size; i += 1) {
        if (!finder.every((v, k) => row[i + k] === v)) continue;
        const light = (from: number): boolean => [0, 1, 2, 3].every((k) => row[from + k] !== true);
        if (light(i - 4) || light(i + 7)) total += 40;
      }
    }
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const v = at(at(grid, y), x);
      if (v) dark += 1;
      if (x + 1 < size && y + 1 < size && at(at(grid, y), x + 1) === v && at(at(grid, y + 1), x) === v && at(at(grid, y + 1), x + 1) === v) {
        total += 3;
      }
    }
  }
  return total + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
}

/** The dark modules as one SVG path, a unit each, inside a quiet zone of four. */
export function qrPath(matrix: QrMatrix): { readonly size: number; readonly d: string } {
  let d = "";
  matrix.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) d += `M${String(x + 4)} ${String(y + 4)}h1v1h-1z`;
    });
  });
  return { size: matrix.length + 8, d };
}
