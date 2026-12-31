import { parseSnippet } from "@muu/core/mail/snippet";

import { questionOf, type Question } from "../store/question";
import { inWholeWords, marksIn, together, type OnPhone } from "./foundHere";

const ask = (text: string): Question => questionOf({ text }, { hidden: [], junk: undefined });
const mark = (text: string, subject: string, preview = "", body?: string) => {
  const { subject: a, preview: b } = marksIn(ask(text), { id: "m1", subject, preview }, body);
  const said = (raw: string | undefined): string | undefined => (raw === undefined ? undefined : parseSnippet(raw).map((one) => (one.isMatch ? `[${one.text}]` : one.text)).join(""));
  return [said(a), said(b)];
};

it("marks the words that were looked for, with whatever accents and capitals they have", () => {
  expect(mark("ano", "Año nuevo, otro ANO", "antes del año")).toEqual(["[Año] nuevo, otro [ANO]", "antes del [año]"]);
  expect(mark("reun", "Reunión del lunes")).toEqual(["[Reunión] del lunes", undefined]);
  expect(mark('"reun"', "Reunión del lunes")).toEqual([undefined, undefined]);
  expect(mark('"del lunes"', "Lunes del mes; reunión del lunes")).toEqual(["Lunes del mes; reunión [del lunes]", undefined]);
  expect(mark("bea@example", "De bea@example.org")).toEqual(["De [bea@example].org", undefined]);
  expect(mark('uno "uno dos"', "uno dos")).toEqual(["[uno dos]", undefined]);
  expect(mark("uno -dos", "uno dos")).toEqual(["[uno] dos", undefined]);
});

it("shows the place of the text where it is, when the preview does not have it", () => {
  const body = `${"palabra ".repeat(500)}el zorzal canta ${"otra ".repeat(500)}`;
  const [, preview] = mark("zorzal", "", "palabra palabra", body);
  expect(preview).toMatch(/^palabra .*el \[zorzal\] canta otra/);
  expect(preview!.length).toBeLessThan(300);
});

it("never gives as markup what somebody wrote in a message", () => {
  const found = marksIn(ask("zorzal"), { id: "m1", subject: '<mark>no</mark> <b onclick="x()">zorzal</b> &lt; &', preview: "" }, undefined);
  expect(found.subject).toBe("&lt;mark&gt;no&lt;/mark&gt; &lt;b onclick=&#34;x()&#34;&gt;<mark>zorzal</mark>&lt;/b&gt; &amp;lt; &amp;");
  expect(parseSnippet(found.subject).filter(({ isMatch }) => isMatch).map(({ text }) => text)).toEqual(["zorzal"]);
});

it("goes through a long text once", () => {
  const before = performance.now();
  marksIn(ask("zorzal"), { id: "m1", subject: "", preview: "" }, "ñandú ".repeat(5_400));
  expect(performance.now() - before).toBeLessThan(200);
});

it("of several accounts, says what is true of all of them", () => {
  const one: OnPhone = { since: null, textSince: 5, leavesSpamOut: false, cannot: [] };
  expect(together([])).toBeUndefined();
  expect(together([one])).toBe(one);
  expect(together([one, { since: 9, textSince: null, leavesSpamOut: true, cannot: ["cc"] }, { ...one, since: 3 }])).toEqual({ since: 9, textSince: 5, leavesSpamOut: true, cannot: ["cc"] });
  expect(together([one, { ...one, since: undefined, textSince: undefined }])).toMatchObject({ since: undefined, textSince: undefined });
});

it("in whole words, as the server looks for them", () => {
  expect(inWholeWords(ask("uno -dos")).branches[0]?.words).toEqual({ all: [{ text: "uno", isBeginning: false }], none: [{ text: "dos", isBeginning: false }] });
});
