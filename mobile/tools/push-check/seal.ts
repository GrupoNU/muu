import { createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

/** What a server does to a notice before anybody carries it (RFC 8291 and 8188): 2048 bytes, always. */
export function seal(plain: string, { p256dh, auth }: { readonly p256dh: string; readonly auth: string }): string {
  const phone = Buffer.from(p256dh, "base64url");
  const mine = createECDH("prime256v1");
  const sender = mine.generateKeys();
  const salt = randomBytes(16);
  const hkdf = (key: Buffer, from: Buffer, about: Buffer, size: number): Buffer => Buffer.from(hkdfSync("sha256", key, from, about, size));
  const secret = hkdf(mine.computeSecret(phone), Buffer.from(auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), phone, sender]), 32);
  const key = hkdf(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const text = Buffer.concat([Buffer.from(plain), Buffer.from([2])]);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const sealed = Buffer.concat([cipher.update(Buffer.concat([text, Buffer.alloc(2048 - 86 - 16 - text.length)])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(2048);
  return Buffer.concat([salt, size, Buffer.from([sender.length]), sender, sealed]).toString("base64url");
}
