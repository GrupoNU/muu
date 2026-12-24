import { systemSrv, readMessage } from "./srv";

const bytes = (...parts: (number | string)[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((part) => (typeof part === "number" ? [part] : [...Buffer.from(part, "latin1")])));
const label = (text: string): (number | string)[] => [text.length, text];

const QUESTION = [...label("_jmap"), ...label("_tcp"), ...label("example"), ...label("com"), 0, 0, 33, 0, 1];
const HEADER = (answers: number, code = 0): number[] => [0, 7, 0x81, 0x80 | code, 0, 1, 0, answers, 0, 0, 0, 0];
/** `mail` and a pointer to "example.com" at byte 23 of the question. */
const TARGET = [...label("mail"), 0xc0, 23];
const SRV = [0xc0, 12, 0, 33, 0, 1, 0, 0, 0, 60, 0, 13, 0, 10, 0, 5, 0x01, 0xbb, ...TARGET];
const CNAME = [0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 2, 0xc0, 12];

describe("SRV records from the system's resolver", () => {
  it("are read out of a DNS message, whatever comes with them", () => {
    expect(readMessage(bytes(...HEADER(2), ...QUESTION, ...CNAME, ...SRV))).toEqual([
      { priority: 10, weight: 5, port: 443, target: "mail.example.com" },
    ]);
  });

  it("are none when the name does not exist", () => {
    expect(readMessage(bytes(...HEADER(0, 3), ...QUESTION))).toEqual([]);
    expect(readMessage(bytes(...HEADER(0), ...QUESTION))).toEqual([]);
  });

  it("are an error, and not none, when the answer cannot be read", () => {
    expect(() => readMessage(bytes(...HEADER(0, 2), ...QUESTION))).toThrow();
    expect(() => readMessage(bytes(...HEADER(1), ...QUESTION))).toThrow();
    // A name that points at itself.
    expect(() => readMessage(bytes(...HEADER(1), 0xc0, 12, 0, 33, 0, 1))).toThrow();
  });

  it("come one by one from iOS, and not at all from an old Android", async () => {
    const record = Buffer.from(bytes(0, 1, 0, 2, 1, 0xbb, ...label("a"), ...label("example"), ...label("com"), 0));
    const from = (answer: string | string[] | null) => systemSrv({ querySrv: () => Promise.resolve(answer) });
    const signal = new AbortController().signal;
    expect(await from([record.toString("base64url")])("x", signal)).toEqual([
      { priority: 1, weight: 2, port: 443, target: "a.example.com" },
    ]);
    await expect(from(null)("x", signal)).rejects.toThrow();
  });
});
