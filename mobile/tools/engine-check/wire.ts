import { URL as Expected } from "whatwg-url-minimum";

import { plain, readings } from "./addresses";

export * from "../../src/net/wire";

/**
 * In a test build only (metro.config.js): this phone's answers, in its log,
 * for addresses.test.ts to compare. In pieces, because a line of the log has a limit.
 */
const say = (kind: string, text: string): void => {
  console.log(`MUUENGINE ${kind} ${text}`);
};

setTimeout(() => {
  const { HermesInternal } = globalThis as { readonly HermesInternal?: { getRuntimeProperties?: () => Record<string, unknown> } };
  say("engine", HermesInternal === undefined ? "not Hermes" : `Hermes ${JSON.stringify(HermesInternal.getRuntimeProperties?.()["OSS Release Version"] ?? "")}`);
  // The class itself, or one that extends it: not React Native's incomplete one.
  say("class", (URL as unknown) === Expected ? "whatwg-url-minimum" : `another: ${String(URL).slice(0, 80)}`);
  readings().forEach((line, index) => {
    const text = encodeURIComponent(plain(line));
    for (let at = 0, piece = 0; at < text.length; at += 3000, piece += 1) say(`line ${index} ${piece}`, text.slice(at, at + 3000));
  });
  say("end", "");
}, 3000);
