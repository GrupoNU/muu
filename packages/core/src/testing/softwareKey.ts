/**
 * The phone's cryptography, in software: Node's, for tests. It signs the way
 * Android and iOS do, in DER, so that the conversion is exercised too.
 */

import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

import { joinedSignature, type DeviceCrypto, type DeviceKey } from "../signin/proof";

export const nodeCrypto: DeviceCrypto = {
  sha256: (text) => createHash("sha256").update(text, "utf8").digest("base64url"),
  random: (bytes) => randomBytes(bytes).toString("base64url"),
};

export function softwareKey(): DeviceKey {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x = "", y = "" } = publicKey.export({ format: "jwk" });
  return {
    x,
    y,
    sign: (text) =>
      Promise.resolve(joinedSignature(sign("sha256", Buffer.from(text), privateKey).toString("base64url"))),
  };
}
