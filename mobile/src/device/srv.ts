import type { SrvRecord, SrvResolver } from "@muu/core/signin/discovery";
import { fromBase64Url } from "@muu/core/signin/proof";

import type { MuuDeviceModule } from "../../modules/muu-device";

const TYPE_SRV = 33;
const NAME_ERROR = 3;

/**
 * SRV records from the system's own resolver: nobody else learns which domain
 * somebody signs in at. What it says proves nothing, and discovery knows that.
 */
export function systemSrv(native: Pick<MuuDeviceModule, "querySrv">): SrvResolver {
  return async (name) => {
    const answer = await native.querySrv(name);
    if (answer === null) throw new Error("this system cannot ask for SRV records");
    return typeof answer === "string"
      ? readMessage(fromBase64Url(answer))
      : answer.map((data) => readRecord(new Reader(fromBase64Url(data))));
  };
}

/** The SRV records of a DNS message (RFC 1035 §4, RFC 2782). Throws on a malformed one. */
export function readMessage(message: Uint8Array): SrvRecord[] {
  const reader = new Reader(message);
  reader.skip(2);
  const flags = reader.short();
  const [questions, answers] = [reader.short(), reader.short()];
  reader.skip(4);
  const code = flags & 0xf;
  if (code === NAME_ERROR) return [];
  if (code !== 0) throw new Error(`the resolver answered with error ${code}`);
  for (let i = 0; i < questions; i += 1) {
    reader.name();
    reader.skip(4);
  }
  const records: SrvRecord[] = [];
  for (let i = 0; i < answers; i += 1) {
    reader.name();
    const type = reader.short();
    reader.skip(6);
    const end = reader.short() + reader.at;
    if (type === TYPE_SRV) records.push(readRecord(reader));
    reader.at = end;
  }
  return records;
}

function readRecord(reader: Reader): SrvRecord {
  return { priority: reader.short(), weight: reader.short(), port: reader.short(), target: reader.name() };
}

class Reader {
  at = 0;

  constructor(private readonly bytes: Uint8Array) {}

  private byte(): number {
    const value = this.bytes[this.at];
    if (value === undefined) throw new Error("the DNS message is cut short");
    this.at += 1;
    return value;
  }

  short(): number {
    return (this.byte() << 8) | this.byte();
  }

  skip(count: number): void {
    this.at += count;
  }

  /** A name, following the pointers that shorten it (RFC 1035 §4.1.4). */
  name(): string {
    const labels: string[] = [];
    let after: number | undefined;
    for (let steps = 0; steps < 128; steps += 1) {
      const length = this.byte();
      if (length === 0) {
        if (after !== undefined) this.at = after;
        return labels.join(".");
      }
      if (length >= 0xc0) {
        const target = ((length & 0x3f) << 8) | this.byte();
        after ??= this.at;
        this.at = target;
        continue;
      }
      let label = "";
      for (let i = 0; i < length; i += 1) label += String.fromCharCode(this.byte());
      labels.push(label);
    }
    // It points at itself.
    throw new Error("the DNS message has an endless name");
  }
}
