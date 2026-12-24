import { requireNativeModule } from "expo";

/** What android/ and ios/ next to this file implement. Binary values are base64url. */
export interface MuuDeviceModule {
  sha256(text: string): string;
  random(bytes: number): string;
  /** Replaces a key of the same name. */
  createKey(name: string): Promise<NativeKey>;
  readKey(name: string): Promise<NativeKey | null>;
  /** ECDSA with SHA-256, in ASN.1. */
  sign(name: string, text: string): Promise<string>;
  deleteKey(name: string): Promise<void>;
  listKeys(): Promise<string[]>;
  /**
   * Asks the system's resolver for SRV records. Android gives the whole DNS
   * message, iOS the data of each record; null when it has no way to ask.
   */
  querySrv(name: string): Promise<string | readonly string[] | null>;
}

export interface NativeKey {
  readonly x: string;
  readonly y: string;
  /** Where the private half lives: "strongbox", "tee", "enclave" or "software". */
  readonly storage: string;
}

export default requireNativeModule<MuuDeviceModule>("MuuDevice");
