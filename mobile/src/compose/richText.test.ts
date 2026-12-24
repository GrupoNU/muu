import { fromHtml, isBlank, linkAddress, plain, readRichText, toHtml, toText, type RichText, type Style } from "./richText";

const styled = (text: string, ...spans: readonly (readonly [string, Style, string?])[]): RichText => ({
  text,
  spans: spans.map(([part, style, value]) => {
    const start = text.indexOf(part);
    return { start, end: start + part.length, style, ...(value === undefined ? {} : { value }) };
  }),
});

describe("what is written, as HTML", () => {
  it("is a line for each line, and markup only from here", () => {
    expect(toHtml(plain("Hola <b>Ana</b> & co\n\nChau"))).toBe(
      "<div>Hola &lt;b&gt;Ana&lt;/b&gt; &amp; co</div><div><br></div><div>Chau</div>",
    );
  });

  it("closes what it opens where styles cross", () => {
    const rich: RichText = { text: "abcdef", spans: [{ start: 0, end: 4, style: "bold" }, { start: 2, end: 6, style: "italic" }] };
    expect(toHtml(rich)).toBe("<div><b>ab</b><b><i>cd</i></b><i>ef</i></div>");
  });

  it("keeps spaces, and goes on over a line break", () => {
    expect(toHtml(plain("a  b"))).toBe("<div>a&nbsp;&nbsp;b</div>");
    expect(toHtml(styled("uno\ndos", ["uno\ndos", "bold"]))).toBe("<div><b>uno</b></div><div><b>dos</b></div>");
  });

  it("makes one list of the lines with a bullet", () => {
    const rich = styled("Falta:\npan\nleche\nListo", ["pan\nleche", "bullet"]);
    expect(toHtml(rich)).toBe("<div>Falta:</div><ul><li>pan</li><li>leche</li></ul><div>Listo</div>");
    expect(toText(rich)).toBe("Falta:\n- pan\n- leche\nListo");
  });

  it("does not let a value out of its attribute", () => {
    const evil = 'https://x.example/"><script>';
    expect(toHtml(styled("ver", ["ver", "link", evil]))).toBe('<div><a href="https://x.example/&quot;&gt;&lt;script&gt;">ver</a></div>');
    expect(toHtml(styled("ver", ["ver", "link", "javascript:alert(1)"]))).toBe("<div>ver</div>");
    expect(toHtml(styled("ver", ["ver", "color", 'red" onclick="x']))).toBe("<div>ver</div>");
  });

  it("says in the text version where a link goes", () => {
    expect(toText(styled("ver los planos ya", ["los planos", "link", "https://x.example/a"]))).toBe(
      "ver los planos <https://x.example/a> ya",
    );
    expect(toText(styled("x.example", ["x.example", "link", "https://x.example/"]))).toBe("x.example");
  });
});

describe("a draft from somewhere else", () => {
  it.each<[string, RichText]>([
    ["paragraphs", plain("Hola\n\nChau")],
    ["styles", styled("uno dos tres", ["uno", "bold"], ["dos", "italic"], ["tres", "underline"])],
    ["a link and a colour", styled("ver aquí", ["ver", "color", "#c02b3f"], ["aquí", "link", "https://x.example/"])],
    ["a list", styled("a\nb\nc", ["b", "bullet"])],
  ])("reads back %s", (_what, rich) => {
    expect(fromHtml(toHtml(rich))).toEqual({ rich, simplified: false });
  });

  it("keeps the words of what does not fit, and says so", () => {
    const { rich, simplified } = fromHtml("<h1>Título</h1><table><tr><td>uno</td></tr></table>");
    expect(rich.text).toBe("Título\nuno");
    expect(simplified).toBe(true);
  });
});

it("does not trust the numbers of the editor", () => {
  expect(readRichText({ text: "hola", spans: [{ start: -3, end: 99, style: "bold" }, { start: 1, end: 2, style: "blink" }] })).toEqual({
    text: "hola",
    spans: [{ start: 0, end: 4, style: "bold" }],
  });
  expect(readRichText(null)).toEqual(plain(""));
  expect(isBlank(plain(" \n "))).toBe(true);
});

it.each([
  ["example.com/a", "https://example.com/a"],
  ["ana@example.com", "mailto:ana@example.com"],
  ["HTTP://example.com", "http://example.com/"],
  ["tel:+54342", "tel:+54342"],
  ["javascript:alert(1)", undefined],
  ["dos palabras", undefined],
  ["hola", undefined],
  ["", undefined],
])("takes %s for a link as %s", (typed, address) => {
  expect(linkAddress(typed)).toBe(address);
});
