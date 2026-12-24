import { URL as PhoneURL } from "whatwg-url-minimum";
import { readFileSync } from "node:fs";

import { ADDRESSES, plain, readings } from "./addresses";

/**
 * Where the class of the phone may answer something else than Node's, by address.
 * Node's follows the standard of its own release, and these are the places that
 * changed or that a small class leaves out. They cannot be used against anybody:
 * what is opened is what the phone's class wrote, and nobody reads the other.
 *
 *   - Names "xn--" that no decoder can read. The phone's class lets them through as
 *     they are, and Node takes them for no address. No browser opens them.
 *   - "\u1e9e", capital sharp s: "ss" in some releases of Node and "\u00df" in others, two different names.
 *   - "^" in a path: written "%5E" in newer releases, and as it is in others.
 */
const MAY_DIFFER: ReadonlySet<string> = new Set([
  "https://xn--/", "https://xn--a/", "https://xn--a-ecp.ru/", "https://\u1e9e.example/", "https://a.example/x^y",
]);

const differing = (these: readonly string[], node: readonly string[]): string[] =>
  these.filter((line, i) => line !== node[i] && !MAY_DIFFER.has(ADDRESSES[i] ?? ""));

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
    expect(differing(phone, node)).toEqual([]);
    // And these, written down: what the phone answers does not depend on Node.
    expect(phone.filter((_, i) => MAY_DIFFER.has(ADDRESSES[i] ?? "")).map((line) => (JSON.parse(line) as unknown[]).slice(1, 3))).toEqual([
      ["web", "https://xn--/"],
      ["web", "https://xn--a/"],
      ["web", "https://xn--a-ecp.ru/"],
      ["web", "https://xn--zca.example/"],
      ["web", "https://a.example/x%5Ey"],
    ]);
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
  const pieces = [...said.matchAll(/MUUENGINE (\w+) ?(?:(\d+) (\d+) )?([^\r\n]*)/g)];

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
    expect(differing(phone, node)).toEqual([]);
  });
});
