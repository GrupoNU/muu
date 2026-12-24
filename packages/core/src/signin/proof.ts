/**
 * Proof of possession (DPoP, RFC 9449), as an app makes it: a small signed
 * statement that goes with each request and is good for that request only. A
 * token copied from the phone opens nothing without the key, and the key never
 * leaves the phone's security chip.
 *
 * The key itself, the hash and the random numbers are the phone's
 * ({@link DeviceKey}, {@link DeviceCrypto}). Everything between them is text, so
 * no binary value crosses into native code and back. ES256 only (spec A-S4).
 */

/** What the phone's own cryptography provides. Every value is base64url without padding. */
export interface DeviceCrypto {
  /** SHA-256 of the text's UTF-8 bytes. */
  sha256(text: string): string;
  /** That many bytes from the system's secure generator. */
  random(bytes: number): string;
}

/** One P-256 key, whose private half nobody can read. */
export interface DeviceKey {
  /** The public point: 32 bytes each, base64url. */
  readonly x: string;
  readonly y: string;
  /** ECDSA with SHA-256 over the text, as R‖S in base64url (see {@link joinedSignature}). */
  sign(text: string): Promise<string>;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Base64url without padding (RFC 7515 §2). */
export function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const [a = 0, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    out += (ALPHABET[a >> 2] ?? "") + (ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)] ?? "");
    if (b !== undefined) out += ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)] ?? "";
    if (c !== undefined) out += ALPHABET[c & 63] ?? "";
  }
  return out;
}

export function fromBase64Url(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let held = 0;
  let at = 0;
  for (const char of text) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) throw new Error("not base64url");
    held = ((held << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (held >> bits) & 0xff;
    }
  }
  return out;
}

/** UTF-8 of the text, in base64url. */
export const encodeText = (text: string): string => toBase64Url(new TextEncoder().encode(text));

/** Bytes of one coordinate of P-256. */
const HALF = 32;

/**
 * A signature as phones make it (ASN.1 DER: two numbers of any length) in the
 * form a JWS takes (RFC 7518 §3.4): both numbers at their full 32 bytes, one
 * after the other. Takes and returns base64url.
 */
export function joinedSignature(der: string): string {
  const bytes = fromBase64Url(der);
  let at = 0;
  const next = (): number => {
    const value = bytes[at++];
    if (value === undefined) throw new Error("not a signature");
    return value;
  };
  const header = (tag: number): number => {
    if (next() !== tag) throw new Error("not a signature");
    // Two numbers of 33 bytes at most: the length always fits one byte.
    const length = next();
    if (length > bytes.length - at) throw new Error("not a signature");
    return length;
  };
  const out = new Uint8Array(2 * HALF);
  if (header(0x30) !== bytes.length - at) throw new Error("not a signature");
  for (const end of [HALF, 2 * HALF]) {
    const length = header(0x02);
    let digits = bytes.subarray(at, at + length);
    at += length;
    // DER puts a zero in front of a number whose first bit is set.
    while (digits.length > HALF && digits[0] === 0) digits = digits.subarray(1);
    if (digits.length === 0 || digits.length > HALF) throw new Error("not a signature");
    out.set(digits, end - digits.length);
  }
  if (at !== bytes.length) throw new Error("not a signature");
  return toBase64Url(out);
}

/** RFC 7638 §3: the required members, in this order, without spaces. */
export function thumbprint(key: Pick<DeviceKey, "x" | "y">, crypto: DeviceCrypto): string {
  return crypto.sha256(`{"crv":"P-256","kty":"EC","x":"${key.x}","y":"${key.y}"}`);
}

export interface ProofInput {
  readonly method: string;
  /** The whole address; query and fragment are left out of the proof (RFC 9449 §4.2). */
  readonly url: string;
  /** The last nonce of the server this goes to, if it gave one. */
  readonly nonce: string | undefined;
  /** On a resource: the access token the request carries. */
  readonly accessToken?: string;
  /** Milliseconds. */
  readonly now: number;
}

/** The value of the `DPoP` header for one request. Never send one twice. */
export async function createProof(key: DeviceKey, crypto: DeviceCrypto, input: ProofInput): Promise<string> {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty: "EC", crv: "P-256", x: key.x, y: key.y } };
  const claims = {
    jti: crypto.random(16),
    htm: input.method,
    htu: input.url.split(/[?#]/, 1)[0],
    iat: Math.floor(input.now / 1000),
    ...(input.nonce === undefined ? {} : { nonce: input.nonce }),
    ...(input.accessToken === undefined ? {} : { ath: crypto.sha256(input.accessToken) }),
  };
  const signed = `${encodeText(JSON.stringify(header))}.${encodeText(JSON.stringify(claims))}`;
  return `${signed}.${await key.sign(signed)}`;
}
