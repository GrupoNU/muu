/** @jest-environment node */
import type { Email } from "@muu/core/mail/types";

import { MOST_TAGS, MOST_TEXT, plainText, textOfHtml } from "./plainText";

const part = (partId: string, type: string) => ({ partId, blobId: null, size: 1, name: null, type, charset: null, disposition: null, cid: null, language: null, location: null });
const body = (type: string, value: string): Email => ({ id: "m1", textBody: [part("1", type)], bodyValues: { "1": { value, isEncodingProblem: false, isTruncated: false } } });

it("gives the words of a message, and none of its markup", async () => {
  expect(textOfHtml('<!DOCTYPE html><html><head><title>No</title><style>.no{color:red}</style></head><body class="no > no"><p>Fac<b>tu</b>ra</p><div>de&nbsp;Pe&ntilde;a</div>1<br>2<!-- no --><script>no()</script></body>').trim()).toBe("Factura de Peña 1 2");
  expect(textOfHtml("a &amp;lt; b &#241; &#xF1; &AACUTE; &Aacute; &#0; &#99999999; 2 < 3")).toBe("a &lt; b ñ ñ &AACUTE; Á 2 < 3");
  expect(await plainText(body("text/plain", "a <b>  b\n\nc"))).toBe("a <b> b c");
  expect(await plainText(body("text/html", "<i>a</i>"))).toBe("a");
  expect(await plainText({})).toBe("");
});

it("joins a word that has marks inside that nobody sees", async () => {
  expect(await plainText(body("text/plain", "pre\u00adsu\u200bpuesto\ufeff"))).toBe("presupuesto");
});

it("stops at its limit", async () => {
  expect(await plainText(body("text/plain", "word ".repeat(MOST_TEXT)))).toHaveLength(MOST_TEXT);
  expect((await plainText(body("text/html", "<p>word</p>".repeat(MOST_TEXT)))).length).toBeLessThanOrEqual(MOST_TEXT);
});

it.each(["<a ", "<!--", "<style>", '<a "', "&", "<", "<p>", "</style "])("goes once through half a megabyte of %s", async (piece) => {
  const before = performance.now();
  await plainText(body("text/html", piece.repeat(524_288 / piece.length)));
  expect(performance.now() - before).toBeLessThan(500);
});

const both = (html: string, plain: string): Email => ({
  id: "m1", textBody: [part("1", "text/plain")], htmlBody: [part("2", "text/html")],
  bodyValues: Object.fromEntries([plain, html].map((value, n) => [String(n + 1), { value, isEncodingProblem: false, isTruncated: false }])),
});

it("has all the texts of a message, and first the one that the reader shows", async () => {
  expect(await plainText(both("<p>La factura de abril</p>", "Tu programa no muestra HTML"))).toBe("La factura de abril Tu programa no muestra HTML");
  // With nothing in it, the reader shows the other one.
  expect(await plainText(both("  ", "Hola"))).toBe("Hola");
  const long = await plainText(both(`<p>${"zorzal ".repeat(MOST_TEXT)}</p>`, "calandria"));
  expect([long.length <= MOST_TEXT, long.startsWith("zorzal"), long.includes("calandria")]).toEqual([true, true, false]);
});

it("has once what is in both, and a part that both lists have", async () => {
  expect(await plainText(both("<p>Hola,<br>Ana</p>", "Hola,\n\nAna"))).toBe("Hola, Ana");
  const one = part("1", "text/plain");
  expect(await plainText({ ...both("", "uno"), textBody: [one], htmlBody: [one] })).toBe("uno");
});

it("does not go on after so many tags", async () => {
  expect(await plainText(body("text/html", `${"<b>".repeat(MOST_TAGS - 1)}zorzal`))).toBe("zorzal");
  expect(await plainText(body("text/html", `${"<b>".repeat(MOST_TAGS + 1)}zorzal`))).toBe("");
});

it("lets the screen go on between the parts, and changes no more than it is going to keep", async () => {
  const count = 20;
  const parts = Array.from({ length: count }, (_, n) => part(String(n), n % 2 === 0 ? "text/html" : "text/plain"));
  // None of it is a word: every part is looked at.
  const value = "\u200b&amp;".repeat(90_000);
  const longest: number[] = [];
  const replace = Object.getOwnPropertyDescriptor(String.prototype, "replace")?.value as (...args: unknown[]) => string;
  const spy = jest.spyOn(String.prototype, "replace").mockImplementation(function (this: string, ...args: unknown[]) {
    longest.push(this.length);
    return Reflect.apply(replace, this, args);
  });
  let rests = 0;
  try {
    await plainText({ textBody: parts, bodyValues: Object.fromEntries(parts.map(({ partId }) => [partId, { value: value.replaceAll("&amp;", ""), isEncodingProblem: false, isTruncated: false }])) }, () => {
      rests += 1;
      return Promise.resolve();
    });
    textOfHtml(value);
  } finally {
    spy.mockRestore();
  }
  expect(rests).toBe(count - 1);
  expect(Math.max(...longest)).toBeLessThanOrEqual(4 * MOST_TEXT + 1);
});
