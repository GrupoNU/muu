import { createPublicKey, createVerify, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import { nodeCrypto, softwareKey } from "../testing/softwareKey";
import { createProof, encodeText, fromBase64Url, joinedSignature, thumbprint, toBase64Url } from "./proof";

const parse = (part: string | undefined): Record<string, unknown> =>
  JSON.parse(Buffer.from(part ?? "", "base64url").toString()) as Record<string, unknown>;
const NOW = 1_798_000_000_500;

describe("base64url", () => {
  it("agrees with Node at every length, and on every byte", () => {
    for (let length = 0; length < 70; length += 1) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length * 101) & 0xff);
      expect(toBase64Url(bytes)).toBe(Buffer.from(bytes).toString("base64url"));
      expect([...fromBase64Url(toBase64Url(bytes))]).toEqual([...bytes]);
    }
  });

  it("refuses what is not", () => {
    expect(() => fromBase64Url("a+b/")).toThrow();
    expect(encodeText("ñandú €")).toBe(Buffer.from("ñandú €").toString("base64url"));
  });
});

describe("the thumbprint of a key", () => {
  // The key of RFC 9449 §4.1 and its thumbprint, §6.1: what the server checks
  // itself against too (internal/oauth/dpop_test.go).
  it("is the one of the RFC", () => {
    const key = {
      x: "l8tFrhx-34tV3hRICRDY9zCkDlpBhF42UQUfWVAWBFs",
      y: "9VE4jf_Ok_o64zbTTlcuNJajHmt6v9TDVrU0CdvGRDA",
    };
    expect(thumbprint(key, nodeCrypto)).toBe("0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I");
  });
});

describe("a signature in the form of a JWS", () => {
  const der = (...parts: number[][]): string => {
    const body = parts.flatMap((digits) => [2, digits.length, ...digits]);
    return toBase64Url(Uint8Array.from([0x30, body.length, ...body]));
  };
  const full = (first: number): number[] => [first, ...Array.from({ length: 31 }, (_, i) => i)];

  it("keeps the full length of both numbers", () => {
    // One short number, one with the zero DER adds.
    const out = fromBase64Url(joinedSignature(der([7], [0, ...full(0x80)])));
    expect(out).toHaveLength(64);
    expect([...out.subarray(0, 32)]).toEqual([...new Array<number>(31).fill(0), 7]);
    expect([...out.subarray(32)]).toEqual(full(0x80));
  });

  it("refuses anything else", () => {
    const good = fromBase64Url(der(full(1), full(1)));
    for (const bad of [
      good.subarray(1),
      good.subarray(0, 40),
      Uint8Array.from([...good, 0]),
      fromBase64Url(der([1, ...full(1)], full(1))),
      fromBase64Url(der([], full(1))),
      new Uint8Array(0),
    ]) {
      expect(() => joinedSignature(toBase64Url(bad))).toThrow();
    }
  });

  it("verifies, whatever numbers come out", async () => {
    const key = softwareKey();
    const publicKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.x, y: key.y }, format: "jwk" });
    for (let i = 0; i < 300; i += 1) {
      const text = `message ${i}`;
      const signature = Buffer.from(await key.sign(text), "base64url");
      expect(signature).toHaveLength(64);
      expect(verify("sha256", Buffer.from(text), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
    }
  });
});

describe("a proof", () => {
  it("says what the request is, signed", async () => {
    const key = softwareKey();
    const proof = await createProof(key, nodeCrypto, {
      method: "POST",
      url: "https://mail.example.com/jmap/api?x=1#y",
      nonce: "n-1",
      accessToken: "mat1_example",
      now: NOW,
    });
    const [header, claims, signature] = proof.split(".");
    expect(parse(header)).toEqual({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty: "EC", crv: "P-256", x: key.x, y: key.y },
    });
    expect(parse(claims)).toEqual({
      jti: expect.stringMatching(/^[\w-]{22}$/) as string,
      htm: "POST",
      htu: "https://mail.example.com/jmap/api",
      iat: 1_798_000_000,
      nonce: "n-1",
      ath: nodeCrypto.sha256("mat1_example"),
    });
    const verifier = createVerify("sha256").update(`${header ?? ""}.${claims ?? ""}`);
    const publicKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.x, y: key.y }, format: "jwk" });
    expect(verifier.verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, signature ?? "", "base64url")).toBe(true);
  });

  it("is never the same twice, and leaves out what there is not", async () => {
    const input = { method: "GET", url: "https://mail.example.com/", nonce: undefined, now: NOW };
    const key = softwareKey();
    const [a, b] = [await createProof(key, nodeCrypto, input), await createProof(key, nodeCrypto, input)];
    expect(parse(a.split(".")[1]).jti).not.toBe(parse(b.split(".")[1]).jti);
    expect(Object.keys(parse(a.split(".")[1])).sort()).toEqual(["htm", "htu", "iat", "jti"]);
  });
});
