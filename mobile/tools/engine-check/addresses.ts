import { canonicalRemoteUrl, classifyUrl } from "@muu/core/mail/html/policy";
import { approveLink, misleadingHost, shownHosts } from "@muu/core/mail/html/linkText";

/**
 * Addresses written to be read in two ways, and what our rules make of each.
 *
 * Every rule about links and images rests on the `URL` of whoever runs it: a
 * browser's, Node's, or on a phone the one Expo installs, run by Hermes. The
 * three have to agree. addresses.test.ts compares the last two with Node running
 * both, and also what a phone wrote in its log (wire.ts).
 */
const ASCII = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));

export const ADDRESSES: readonly string[] = [
  // Who is the host.
  "https://good.example@evil.example/", "https://good.example:443@evil.example", "https://good.example\\@evil.example/",
  "https:\\\\good.example\\b", "https:/\\good.example", "https:good.example", "https:///good.example", "http:/good.example",
  "https://good.example%2f@evil.example/", "https://good.example%40evil.example/", "https://good.example%00.evil.example/",
  "https://good.example;evil.example/", "https://good.example&evil.example/", "https://good.example\t.evil.example/",
  "https://good.example\n@evil.example/", "https://good.example\\.evil.example/", "https://good.example#@evil.example/",
  "https://good.example?@evil.example/", "https://user:pa ss@a.example/", "https://user%40x@a.example/", "https://@/", "https://:@a.example/",
  "HTTPS://A.EXAMPLE:0443/", "https://a.example:99999/", "https://a.example:/", "https://a.example:8a/", "https://a..b/", "https://.a/", "https://a.b./",
  // Other alphabets.
  "https://\u0430\u0440\u0440\u04cf\u0435.example/", "https://b\u0430nco.example/", "https://xn--80ak6aa92e.com/", "https://xn--/", "https://xn--a/", "https://xn--a-ecp.ru/",
  "https://\u00f1and\u00fa.example/", "https://fa\u00df.example/", "https://\u0130.example/", "https://\u200d\u0430.example/", "https://a\u200bb.example/", "https://a\u00adb.example/",
  "https://a\u2024b.example/", "https://a\u3002b.example/", "https://a\uff0eb.example/", "https://a\uff61b.example/", "https://a\uff0fb.example/", "https://a\u2100b.example/",
  "https://a\u2044b.example/", "https://a\uff20b.example/", "https://a\uff1ab.example/", "https://\ufdfa.example/", "https://\u2177.example/", "https://\u2460.example/",
  "https://\uff45\uff56\uff49\uff4c.example/", "https://\ud83d\udca9.example/", "https://\ud800.example/", "https://a.example/\ud800", "https://\u05d0a.example/", "https://\u202egro.example/",
  "https://a\u0301.example/", "https://\u00e1.example/", "https://\u1e9e.example/", "https://\u03c2.example/",
  // Numbers.
  "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[2001:DB8::1]:8443/a", "https://[::1%25eth0]/", "https://[::1/", "https://[1:2:3:4:5:6:7:8:9]/",
  "https://0x7f.1/", "https://2130706433/", "https://0177.0.0.1/", "https://1.2.3.4.5/", "https://256.1.1.1/", "https://\uff11\uff12\uff17.0.0.1/", "https://1.2.3/", "https://0xffffffffff/",
  // Percent signs and paths.
  "https://ex%61mple.com/", "https://ex%2fample.com/", "https://%65vil.example/", "https://a.example/%zz", "https://a.example/%", "https://a.example/../..//b",
  "https://a.example/%2e%2e/b", "https://a.example/?a='\"<>`{}", "https://a.example/#a'\"<>`{}", "https://a.example/a b?c d#e f",
  // What is not a page.
  "javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)", " \u000cjavascript:alert(1)",
  "java\u0000script:alert(1)", "javascript&colon;alert(1)", "javascript://example.com/%0aalert(1)", "vbscript:x", "data:text/html,x", "data:image/svg+xml,x",
  "data:image/png;base64,AA", "DATA:image/PNG;base64,AA", "data:image/png,x", "data: image/png;base64,AA", "intent://a#Intent;scheme=https;end", "intent:#Intent;end",
  "market://x", "content://x/y", "file:///etc/hosts", "file://a.example/x", "blob:https://a.example/x", "view-source:https://a.example", "about:blank", "ws://a.example",
  "ftp://a.example/", "sms:1", "geo:0,0", "com.example.muu:/oauth/callback?code=1", "https-intent://a", "//a.example", "/a", "?a", "#a", "", "   ", "https:", "https://", "https://?a", "https://#a",
  "mailto:ana@example.com", "MAILTO:ana@example.com?subject=a b", "mailto:a@b?subject=x\nBcc: y", "mailto:a%40b@c.example", "mailto:", "tel:+54 342", "tel:%2321%23", "tel:*21*1#",
  "cid:a@b", "CID:%3Ca@b%3E", `https://${"a".repeat(300)}.example/`, `https://a.example/${"b".repeat(9000)}`,
  // Each character where it could cut an address in two.
  ...ASCII.flatMap((char) => [
    `https://a${char}b.example/`, `https://a.example${char}@b.example/`, `https://a.example/x${char}y`, `${char}https://a.example/`,
    `https${char}://a.example/`, `java${char}script:x`, `mailto:a${char}@b.example`, `cid:a${char}b`,
  ]),
];

/** The text of a link, and where it goes. */
const PROMISES: readonly (readonly [string, string])[] = [
  ["https://good.example", "https://evil.example/"], ["b\u0430nco.com", "https://banco.com/"], ["ba\u200bnco\uff0ecom", "https://banco.com/"],
  ["www.\u00f1and\u00fa.example", "https://xn--and-6ma2c.example/"], ["ANA@EXAMPLE.COM", "mailto:ana@example.com"], ["informe.pdf", "https://a.example/"],
  ["https://a.example\u202emoc.elpmaxe", "https://a.example/"],
];

/** With the halves of a pair written out: they do not survive a log. */
export const plain = (line: string): string =>
  line.replace(/[\ud800-\udfff]/g, (half) => `\\u${half.charCodeAt(0).toString(16)}`);

/** Everything our rules answer, one line for each question. */
export function readings(): readonly string[] {
  return [
    ...ADDRESSES.map((address) =>
      JSON.stringify([address.slice(0, 80), classifyUrl(address), canonicalRemoteUrl(address), approveLink(address) ?? null]),
    ),
    ...PROMISES.map(([text, href]) => {
      const link = approveLink(href);
      return JSON.stringify([text, shownHosts(text), link === undefined ? null : (misleadingHost(text, link) ?? null)]);
    }),
  ];
}
