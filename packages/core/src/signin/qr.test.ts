import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { encodeQr, qrPath, type QrMatrix } from "./qr";

const TEXT = "https://mail.example.com/pair#v=1&c=9Qm2abcdefghijklmnopqr".repeat(5);

/**
 * Codes made by python-qrcode 8, level M: how much of TEXT, the mask, the version, and
 * SHA-256 of the rows of 0 and 1. One of each version, and every mask.
 */
const MADE_ELSEWHERE = [
  [1, 0, 1, "1391567a70f543125a12de8a6e6c60d68a81102b5513c04b000a2c5b6c3a677d"],
  [15, 1, 2, "578b9adf294c5866afd486ef95a289b6db4f9995b0637cca4931c779d211522e"],
  [30, 2, 3, "34c7a17ea6f241fcd0ee5e2c638847089f15191f3cc141e70f261c29a1e0f8e9"],
  [50, 3, 4, "7f4077970cb914e03464bc78f964df0f4110d710556449656c2d9cc4adccddd1"],
  [80, 4, 5, "0371a1bc14c031151c0baf19dd3eb43da27693817f8f9d3095541d0e4728d57b"],
  [100, 5, 6, "c411558f745bc06247c2ed3e952d2ea62398c0931d59105d40085a42d72dbfa4"],
  [120, 6, 7, "24f302bf0f67336affaa797ab717507d55b8e1afcf19267f953838cad0706137"],
  [150, 7, 8, "be5da566942a52bf4c4402b054835146580e8719080c30d56fed2231f7ae8c7c"],
  [170, 0, 9, "b7d15820f15a2806397e60ed0535eeb1f27bfd6c89652f895aaae47ddd67cbd2"],
  [213, 2, 10, "c75e02ea05eb48a1c8a96982b37e406126e3551232b861a4c90793ff155687e2"],
] as const;

const rows = (m: QrMatrix): string => m.map((r) => r.map((v) => (v ? "1" : "0")).join("")).join("\n");

describe("a QR code", () => {
  it("is the one another program makes", () => {
    expect(MADE_ELSEWHERE.map(([, , version]) => version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const [length, mask, version, hash] of MADE_ELSEWHERE) {
      const code = encodeQr(TEXT.slice(0, length), mask);
      expect(code).toHaveLength(version * 4 + 17);
      expect(createHash("sha256").update(rows(code)).digest("hex"), `version ${String(version)}`).toBe(hash);
    }
  });

  it("chooses one of the masks, always the same", () => {
    const text = TEXT.slice(0, 58);
    const chosen = rows(encodeQr(text));
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((m) => rows(encodeQr(text, m)))).toContain(chosen);
    expect(rows(encodeQr(text))).toBe(chosen);
  });

  it("does not make one that says less than it was given", () => {
    expect(() => encodeQr(TEXT.slice(0, 214))).toThrow(RangeError);
    expect(() => encodeQr("ñ".repeat(107))).toThrow(RangeError);
  });

  it("is drawn inside a quiet zone", () => {
    const { size, d } = qrPath([
      [true, false],
      [false, true],
    ]);
    expect(size).toBe(10);
    expect(d).toBe("M4 4h1v1h-1zM5 5h1v1h-1z");
  });
});
