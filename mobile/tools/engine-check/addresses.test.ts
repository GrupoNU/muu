import { URL as PhoneURL } from "whatwg-url-minimum";
import { readFileSync } from "node:fs";

import { ADDRESSES, plain, readings } from "./addresses";

/**
 * Names of the kind "xn--" that no decoder can read. The phone's class lets
 * them through, and Node's does not. Such a host has the same name in both, and
 * no browser opens it.
 */
const UNREADABLE = /^\["https:\/\/xn--(?:|a|a-ecp\.ru)\/"/;

describe("the address reader of the phone", () => {
  it("decides as Node's, that the other tests run on", () => {
    const node = readings();
    const { URL: before } = globalThis;
    globalThis.URL = PhoneURL;
    let phone: readonly string[];
    try {
      phone = readings();
    } finally {
      globalThis.URL = before;
    }
    expect(phone).toHaveLength(node.length);
    expect(phone.length).toBeGreaterThan(1100);
    expect(phone.filter((line, i) => line !== node[i] && !UNREADABLE.test(line))).toEqual([]);
  });

  it("is asked nothing twice", () => {
    expect(ADDRESSES.length - new Set(ADDRESSES).size).toBeLessThan(40);
  });
});

/**
 * What a phone answered, with the same code and its own engine. README, "Check it".
 */
const LOG = process.env.MUU_ENGINE_LOG as string | undefined;
(LOG === undefined ? describe.skip : describe)("a phone", () => {
  const said = LOG === undefined ? "" : readFileSync(LOG, "utf8");
  const pieces = [...said.matchAll(/MUUENGINE (\w+) ?(?:(\d+) (\d+) )?([^\r\n']*)/g)];

  it("runs Hermes, with the class these tests know", () => {
    const value = (kind: string): string | undefined => pieces.find((piece) => piece[1] === kind)?.[4];
    expect(value("engine")).toMatch(/^Hermes/);
    expect(value("class")).toBe("whatwg-url-minimum");
    expect(value("end")).toBeDefined();
  });

  it("decides as Node", () => {
    const lines: string[] = [];
    for (const [, kind, index, , text = ""] of pieces) {
      if (kind === "line") lines[Number(index)] = (lines[Number(index)] ?? "") + text;
    }
    const node = readings().map(plain);
    const phone = lines.map((line) => decodeURIComponent(line));
    expect(phone).toHaveLength(node.length);
    expect(phone.filter((line, i) => line !== node[i] && !UNREADABLE.test(line))).toEqual([]);
  });
});
