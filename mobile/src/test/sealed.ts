import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Conditions } from "../store/bodies";
import { BLOCK, type SealedFiles } from "../store/files";

/** The same files as folder/SealedFiles.kt, on Node's disk. That one has its own tests. */
export class DiskSealed implements SealedFiles {
  phone: Conditions = { free: 10_000_000_000, saving: false };
  /** Fails when that many blocks were written. */
  most = Infinity;

  /** Where a folder is on this disk. Tests with folders in memory have another place for them. */
  protected place(folder: string): string {
    return folder;
  }

  private at(folder: string, name: string): string {
    return join(this.place(folder), "files", name);
  }

  async sealBlock(folder: string, name: string, key: string, about: string, number: number, bytes: Uint8Array, last: boolean): Promise<void> {
    await Promise.resolve();
    if (number >= this.most) throw new Error("ENOSPC");
    if (bytes.length > BLOCK || (!last && bytes.length !== BLOCK)) throw new Error("Not a block");
    const file = this.at(folder, name);
    if (number === 0) {
      if (!existsSync(this.place(folder))) throw new Error("The account is not here");
      if (!existsSync(join(this.place(folder), "files"))) mkdirSync(join(this.place(folder), "files"));
      writeFileSync(file, randomBytes(32), { flag: "wx" });
    }
    const held = readFileSync(file);
    if (held.length !== 32 + number * (BLOCK + 16)) throw new Error("Not the next block");
    const cipher = createCipheriv("aes-256-gcm", ...this.keyOf(held, key, number));
    cipher.setAAD(this.about(about, last));
    writeFileSync(file, Buffer.concat([held, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]));
  }

  private keyOf(held: Buffer, key: string, number: number): [Buffer, Buffer] {
    const nonce = Buffer.alloc(12);
    nonce.writeInt32BE(number, 8);
    return [createHmac("sha256", Buffer.from(key, "hex")).update(held.subarray(0, 32)).digest(), nonce];
  }

  private about = (about: string, last: boolean): Buffer => Buffer.concat([Buffer.from([1, last ? 1 : 0]), Buffer.from(about)]);

  sealedBlocks(folder: string, name: string): Promise<number> {
    const file = this.at(folder, name);
    return Promise.resolve(existsSync(file) ? Math.max(Math.ceil((statSync(file).size - 32) / (BLOCK + 16)), 0) : 0);
  }

  async openBlock(folder: string, name: string, key: string, about: string, number: number): Promise<string> {
    const count = await this.sealedBlocks(folder, name);
    const held = readFileSync(this.at(folder, name));
    const sealed = held.subarray(32 + number * (BLOCK + 16), 32 + (number + 1) * (BLOCK + 16));
    const cipher = createDecipheriv("aes-256-gcm", ...this.keyOf(held, key, number));
    cipher.setAAD(this.about(about, number === count - 1));
    cipher.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([cipher.update(sealed.subarray(0, -16)), cipher.final()]).toString("latin1");
  }

  eraseSealed(folder: string, name: string): Promise<boolean> {
    rmSync(this.at(folder, name), { force: true });
    return Promise.resolve(true);
  }

  sealedNames(folder: string): Promise<string[]> {
    return Promise.resolve(existsSync(join(this.place(folder), "files")) ? readdirSync(join(this.place(folder), "files")) : []);
  }

  conditions = (): Promise<Conditions> => Promise.resolve(this.phone);
}
