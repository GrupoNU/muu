/** @jest-environment node */
import type { Email } from "@muu/core/mail/types";

import { MOST_TEXT, plainText, textOfHtml } from "./plainText";

const part = (partId: string, type: string) => ({ partId, blobId: null, size: 1, name: null, type, charset: null, disposition: null, cid: null, language: null, location: null });
const body = (type: string, value: string): Email => ({ id: "m1", textBody: [part("1", type)], bodyValues: { "1": { value, isEncodingProblem: false, isTruncated: false } } });

it("gives the words of a message, and none of its markup", () => {
  expect(textOfHtml('<!DOCTYPE html><html><head><title>No</title><style>.no{color:red}</style></head><body class="no > no"><p>Fac<b>tu</b>ra</p><div>de&nbsp;Pe&ntilde;a</div>1<br>2<!-- no --><script>no()</script></body>').trim()).toBe("Factura de Peña 1 2");
  expect(textOfHtml("a &amp;lt; b &#241; &#xF1; &AACUTE; &Aacute; &#0; &#99999999; 2 < 3")).toBe("a &lt; b ñ ñ &AACUTE; Á 2 < 3");
  expect(plainText(body("text/plain", "a <b>  b\n\nc"))).toBe("a <b> b c");
  expect(plainText(body("text/html", "<i>a</i>"))).toBe("a");
  expect(plainText({ id: "m1" })).toBe("");
});

it("joins a word that has marks inside that nobody sees", () => {
  expect(plainText(body("text/plain", "pre\u00adsu\u200bpuesto\ufeff"))).toBe("presupuesto");
});

it("stops at its limit", () => {
  expect(plainText(body("text/plain", "word ".repeat(MOST_TEXT)))).toHaveLength(MOST_TEXT);
  expect(plainText(body("text/html", "<p>word</p>".repeat(MOST_TEXT))).length).toBeLessThanOrEqual(MOST_TEXT);
});

it.each(["<a ", "<!--", "<style>", '<a "', "&", "<", "<p>", "</style "])("goes once through half a megabyte of %s", (piece) => {
  const before = performance.now();
  plainText(body("text/html", piece.repeat(524_288 / piece.length)));
  expect(performance.now() - before).toBeLessThan(500);
});
