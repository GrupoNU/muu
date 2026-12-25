import { AA_NORMAL_TEXT, contrastRatio } from "@muu/core/mail/labelPalette";
import { EMAIL_ALLOWED_ATTRIBUTES, EMAIL_ALLOWED_TAGS } from "@muu/core/mail/html/policy";
import { splitQuotedTail } from "@muu/core/mail/html/quotedTail";
import { ATTACK_CORPUS, type AttackCase } from "@muu/core/testing/htmlCorpus";
import { defaultTreeAdapter, parse, Tokenizer, type DefaultTreeAdapterTypes, type Token } from "parse5";

import { isImageAddress } from "./addresses";
import { sanitizeForPhone, sanitizeInPieces, type SanitizeOptions } from "./sanitize";

const ASK: SanitizeOptions = { remoteImages: false, hasInline: () => false, dark: false };
const SHOW: SanitizeOptions = { ...ASK, remoteImages: true, hasInline: () => true };
const MODES = [ASK, SHOW, { ...SHOW, dark: true }];
const clean = (html: string, options = SHOW): string => sanitizeForPhone(html, options).html;

/** What a tokenizer finds, with nothing telling it how to read a tag. */
function tokens(html: string): string[] {
  const found: string[] = [];
  const tag = (kind: string) => (token: Token.TagToken) => {
    found.push(`${kind}${token.tagName} ${token.attrs.map(({ name, value }) => `${name}=${value}`).join(" ")}`);
  };
  const other = (kind: string) => (): void => {
    found.push(kind);
  };
  const reader = new Tokenizer({}, {
    onStartTag: tag("<"),
    onEndTag: tag("/"),
    onComment: other("comment"),
    onDoctype: other("doctype"),
    onEof: () => undefined,
    onCharacter: () => undefined,
    onNullCharacter: other("null"),
    onWhitespaceCharacter: () => undefined,
  });
  reader.write(html, true);
  return found;
}

function elements(html: string): DefaultTreeAdapterTypes.Element[] {
  const found: DefaultTreeAdapterTypes.Element[] = [];
  parse(html, {
    scriptingEnabled: false,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement: (...args) => {
        const element = defaultTreeAdapter.createElement(...args);
        found.push(element);
        return element;
      },
    },
  });
  return found;
}

const BUILT_BY_THE_PARSER = new Set(["html", "head", "body"]);

/** What has to be true of ANY output, hostile input or not. */
function expectInert(html: string): void {
  for (const element of elements(html)) {
    const { tagName, attrs, namespaceURI } = element;
    if (BUILT_BY_THE_PARSER.has(tagName) && attrs.length === 0) continue;
    expect(EMAIL_ALLOWED_TAGS).toContain(tagName);
    expect(namespaceURI).toBe("http://www.w3.org/1999/xhtml");
    for (const { name, value } of attrs) {
      expect(EMAIL_ALLOWED_ATTRIBUTES).toContain(name);
      if (name === "src") {
        expect(tagName).toBe("img");
        expect(isImageAddress(value)).toBe(true);
      }
      if (name === "href") expect(value).toMatch(/^(https?|mailto|tel):/);
      if (name === "style") expect(value).not.toMatch(/url|expression|@|\\|position|important|\d[sld]?v(h|b|min|max)\b/i);
    }
  }
  // The second reader finds the same tags, neither more nor others: what was
  // written closes everything it opens, inside its own quotes.
  const once = tokens(html);
  expect(once.filter((token) => !/^[</]/.test(token))).toEqual([]);
  // And reading it again changes nothing.
  expect(tokens(clean(html))).toEqual(tokens(clean(clean(html))));
}

/** What the web's parser is not asked, or answers for itself. */
const PARSER_ATTACKS: readonly AttackCase[] = [
  { id: "raw-text-in-svg", attack: "Raw text of HTML is markup inside SVG.", html: `<svg><style><img src=x onerror=alert(1)></style></svg>` },
  { id: "math-style", attack: "A stylesheet inside MathML text turns into HTML.", html: `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">` },
  { id: "integration-point", attack: "HTML inside foreignObject inside SVG.", html: `<svg><foreignObject><a href="javascript:alert(1)"><img src=x onerror=alert(1)></a></foreignObject></svg>` },
  { id: "annotation-xml", attack: "An encoding makes MathML hold HTML.", html: `<math><annotation-xml encoding="text/html"><style><img src=x onerror=alert(1)></style></annotation-xml></math>` },
  { id: "template", attack: "What a template holds is not in the tree.", html: `<template><img src=x onerror=alert(1)></template><p>x</p>` },
  { id: "nested-template-table", attack: "Foster parenting moves markup out of a table.", html: `<table><template><tr><td></template><img src=x onerror=alert(1)><tr><td>x</table>` },
  { id: "noscript-attribute", attack: "Raw text with scripting, markup without.", html: `<noscript><style></noscript><img src=x onerror=alert(1)></style></noscript>` },
  { id: "plaintext", attack: "Everything after it is text, in one parser.", html: `<p>a</p><plaintext></p><img src=x onerror=alert(1)>` },
  { id: "xmp-listing", attack: "Old raw text elements.", html: `<xmp></xmp><img src=x onerror=alert(1)><noembed><p title="</noembed><script>alert(1)</script>">` },
  { id: "attribute-breakout", attack: "A quote inside an attribute ends it when written back.", html: `<a title='"><script>alert(1)</script>' href="https://example.com">x</a>` },
  { id: "attribute-backtick", attack: "Unquoted attributes and backticks.", html: "<p title=`x`onclick=alert(1) lang=`>x</p>" },
  { id: "entity-markup", attack: "Text that is markup once decoded.", html: `&lt;img src=x onerror=alert(1)&gt;<p title="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;">x</p>` },
  { id: "double-entity", attack: "Text decoded twice.", html: `&amp;lt;script&amp;gt;alert(1)` },
  { id: "null-in-tag", attack: "NUL characters dropped after the check.", html: `<scr\u0000ipt>alert(1)</scr\u0000ipt><img s\u0000rc=x on\u0000error=alert(1)><a href="java\u0000script:alert(1)">x</a>` },
  { id: "form-feed-href", attack: "White space only some parsers trim.", html: `<a href="\u000c\u0001 javascript:alert(1)">x</a><a href="&#1;javascript:alert(1)">y</a>` },
  { id: "comment-bang", attack: "Comments that end with --!>.", html: `<!-- --!><img src=x onerror=alert(1)> --><p>x</p>` },
  { id: "cdata", attack: "CDATA is a comment in HTML and text in SVG.", html: `<![CDATA[><img src=x onerror=alert(1)>]]><svg><![CDATA[<img src=x onerror=alert(1)>]]></svg>` },
  { id: "processing-instruction", attack: "A comment for HTML, not for XML.", html: `<?xml-stylesheet href="https://evil.example/s.css"?><?><img src=x onerror=alert(1)>` },
  { id: "frameset", attack: "A document without a body.", html: `<frameset onload=alert(1)><frame src="https://evil.example"></frameset>` },
  { id: "body-handlers", attack: "Attributes merged into the body.", html: `<p>x<body onload=alert(1) background="https://evil.example/a.png">` },
  { id: "select-breakout", attack: "What a select drops, and what it does not.", html: `<select><option><iframe></select><img src=x onerror=alert(1)></iframe>` },
  { id: "app-scheme", attack: "Android schemes that open other apps or files.", html: `<a href="intent://x#Intent;component=com.example/.A;end">a</a><a href="content://com.example.muu.files/x">b</a><a href="com.example.muu:/oauth/callback?code=1">c</a><img src="content://media/1">` },
  { id: "own-image-address", attack: "An address of ours, to be shown somebody else's image.", html: `<img src="https://image.invalid/0"><img src="https://image.invalid/7/../0">` },
  { id: "style-escape", attack: "CSS written in escapes, comments and entities.", html: `<p style="background:u\\72l(https://evil.example/a)">x</p><p style="color:red/**/;background:u/**/rl(https://evil.example/b)">y</p><p style="background&colon;url&lpar;https://evil.example/c&rpar;">z</p>` },
  { id: "tab-in-image-url", attack: "A beacon with its address split.", html: `<img src="ht\ntps://evil.example/a.gif"><img src="//evil.example/b.gif">` },
];

describe("the attacks the web withstands", () => {
  it.each(ATTACK_CORPUS)("$id: $attack", (attack) => {
    for (const mode of MODES) {
      const html = clean(attack.html, mode);
      for (const needle of attack.mustNotContain ?? []) expect(html.toLowerCase()).not.toContain(needle.toLowerCase());
      for (const pattern of attack.mustNotMatch ?? []) expect(html).not.toMatch(pattern);
      expectInert(html);
    }
  });
});

describe("the attacks on two parsers that disagree", () => {
  it.each(PARSER_ATTACKS)("$id: $attack", ({ html }) => {
    for (const mode of MODES) {
      const output = clean(html, mode);
      expectInert(output);
      expect(output).not.toContain("evil.example");
    }
  });

  it("holds against markup made at random", () => {
    const pieces = [
      "<svg>", "</svg>", "<math>", "<mtext>", "<style>", "</style>", "<!--", "-->", "--!>", "<table>", "<tr>", "<td>", "</table>",
      "<template>", "</template>", "<noscript>", "</noscript>", "<title>", "</title>", "<textarea>", "</textarea>", "<select>", "<p>", "</p>",
      "<a href='https://example.com?a=\"&b=<'>", "</a>", "<b>", "</b>", "<img src=x onerror=alert(1)>", "<img src='https://evil.example/a'>",
      "<script>", "</script>", "<div title='", "'>", "\"", ">", "<", "&lt;", "&quot;", "\u0000", "<![CDATA[", "]]>", "<foreignObject>", "x", " ",
      "<p style='color:red;background:url(x)'>", "<plaintext>", "<xmp>", "</xmp>", "<mglyph>", "<br>", "</br>", "<form>", "<input name=x>",
    ];
    // Always the same ones: a failure has to be there again to be mended.
    let seed = 20261224;
    const next = (below: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * below);
    };
    for (let i = 0; i < 1500; i += 1) {
      const html = Array.from({ length: 3 + next(14) }, () => pieces[next(pieces.length)]).join("");
      expectInert(clean(html, MODES[i % MODES.length]));
    }
  });
});

describe("a message made to be expensive", () => {
  const under = (ms: number, work: () => unknown): void => {
    const start = Date.now();
    work();
    expect(Date.now() - start).toBeLessThan(ms);
  };

  it("nested without end keeps its text and not its depth", () => {
    under(4000, () => {
      const { html, text } = sanitizeForPhone(`${"<div>".repeat(50_000)}hola`, ASK);
      expect(html.match(/<div>/g)?.length).toBeLessThan(300);
      expect(text).toBe("hola");
    });
  });

  it("with everything at one level is read whole", () => {
    const { html } = sanitizeForPhone("x<br>".repeat(55_000), ASK);
    expect(html.match(/<br>/g)).toHaveLength(55_000);
  });

  it("is given up when a few tags ask for millions of elements", () => {
    const fonts = Array.from({ length: 4000 }, (_, i) => `<font size=${i}>`).join("");
    under(4000, () => {
      // Each paragraph opens again every font the first one left open.
      expect(() => sanitizeForPhone(`<p>${fonts}${"<p>x".repeat(4000)}`, ASK)).toThrow();
    });
  });
});

describe("a long message, in pieces", () => {
  it("comes out as it does in one", async () => {
    const all = [...ATTACK_CORPUS, ...PARSER_ATTACKS].map(({ html }) => html).join("<p>\ud83d\udc2e &amp; más</p>\r\n");
    // A different cut each time, through tags, entities and pairs of characters.
    for (const before of ["", "x", "xxxxxxx", "x".repeat(4093)]) {
      const source = `${before}${all}`.repeat(3);
      let pauses = 0;
      const result = await sanitizeInPieces(source, SHOW, () => {
        pauses += 1;
        return Promise.resolve();
      });
      expect(result).toEqual(sanitizeForPhone(source, SHOW));
      expect(pauses).toBeGreaterThan(3);
    }
  });

  it("is given up in the middle when nobody waits for it", async () => {
    await expect(sanitizeInPieces("x".repeat(9000), SHOW, () => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
  });
});

describe("links", () => {
  it("say the address the way this parser read it", () => {
    expect(clean(`<a href=" HTTPS://EXAMPLE.com:443/a b?c&d ">x</a>`)).toBe(`<a href="https://example.com/a%20b?c&amp;d">x</a>`);
  });

  it("have one host, whoever reads them", () => {
    // Browsers take the backslash for a slash; others, for part of the name.
    expect(clean(String.raw`<a href="https:\\evil.example\@example.com/">x</a>`)).toBe(
      `<a href="https://evil.example/@example.com/">x</a>`,
    );
  });

  it("lose a destination that is not a page, an address or a telephone, and keep the text", () => {
    expect(clean(`<a href="file:///etc/hosts">x</a><a href="/pay">y</a>`)).toBe("<a>x</a><a>y</a>");
    expect(clean(`<a href="mailto:ana@example.com" target=_top ping=x>x</a>`)).toBe(`<a href="mailto:ana@example.com">x</a>`);
  });
});

describe("where the links go", () => {
  const linksOf = (html: string) => [...sanitizeForPhone(html, ASK).links];

  it("is listed as it is in the document, with the other host its text shows", () => {
    expect(
      linksOf(
        `<a href="https://EVIL.example\\a">Entrá a <b>https://correo</b>.example.com</a><a href="https://example.com/x">example.com</a><a href="mailto:a@example.com">x</a><a href="javascript:x">https://example.com</a>`,
      ),
    ).toEqual([
      ["https://evil.example/a", "correo.example.com"],
      ["https://example.com/x", undefined],
      ["mailto:a@example.com", undefined],
    ]);
  });

  it("finds the other host at the end of a long text, and behind what is not seen", () => {
    const shown = (text: string) => linksOf(`<a href="https://evil.example/">${text}</a>`)[0]?.[1];
    expect(shown(`${"palabra ".repeat(5000)}banco.com`)).toBe("banco.com");
    expect(shown(`${"<b>palabra </b>".repeat(5000)}banco.com`)).toBe("banco.com");
    expect(shown(`${"palabra ".repeat(200)}banco.com${" palabra".repeat(5000)}`)).toBe("banco.com");
    // Blank and invisible characters do not count: with them alone there is no middle to hide in.
    const nothing = "\u200b \u2060\n".repeat(5000);
    expect(shown(`${"palabra ".repeat(200)}${nothing}banco.com${nothing}${"palabra ".repeat(200)}`)).toBe("banco.com");
    const elements = "<b> </b>".repeat(5000);
    expect(shown(`x${elements}banco.com${elements}x`)).toBe("banco.com");
  });

  it("does not forget the text that lied when another one did not", () => {
    const honest = `<a href="https://evil.example/">Ver</a>`;
    const liar = `<a href="https://evil.example/">banco.com</a>`;
    expect(linksOf(honest + liar)).toEqual([["https://evil.example/", "banco.com"]]);
    expect(linksOf(liar + honest)).toEqual([["https://evil.example/", "banco.com"]]);
  });
});

describe("images", () => {
  const html = `<img src="https://example.com/a.png?u=1" alt="Casa"><img src="cid:logo@x"><img src="https://example.com/a.png?u=1">`;

  it("are numbers in the document, and what they are stays outside", () => {
    const result = sanitizeForPhone(html, SHOW);
    expect(result.html).toBe(
      `<img src="https://image.invalid/0" alt="Casa"><img src="https://image.invalid/1"><img src="https://image.invalid/0">`,
    );
    expect(result.images).toEqual([{ remote: "https://example.com/a.png?u=1" }, { cid: "logo@x" }]);
  });

  it("written inside the message are numbers too", () => {
    const { html, images, blockedImages } = sanitizeForPhone(`<img src="data:image/png;base64,AAAA"><img src="data:image/svg+xml;base64,AA">`, ASK);
    expect(html).toBe(`<img src="https://image.invalid/0"><img>`);
    expect(images).toEqual([{ data: "data:image/png;base64,AAAA" }]);
    expect(blockedImages).toBe(1);
  });

  it("wait when nobody asked for them, and are counted", () => {
    const result = sanitizeForPhone(html, { ...ASK, hasInline: () => true });
    expect(result.html).not.toContain("example.com");
    expect(result.blockedImages).toBe(2);
    expect(result.remoteUrls).toEqual(["https://example.com/a.png?u=1"]);
    expect(result.images).toEqual([{ cid: "logo@x" }]);
  });

  it("made not to be seen are not asked for at all", () => {
    const beacons = `<img src="https://t.example/1" width=1 height=1><img src="https://t.example/2" style="display:none"><div style="display:none"><img src="https://t.example/3"></div><img src="https://t.example/4" style="width:0px;height:0px">`;
    const result = sanitizeForPhone(beacons, SHOW);
    expect(result.remoteUrls).toEqual([]);
    expect(result.blockedImages).toBe(0);
    expect(result.html).not.toContain("<img");
  });

  it("keep the shape the message gave them when they shrink", () => {
    expect(clean(`<img src="https://example.com/line.gif" width="600" height="1">`)).toContain(
      `style="width: 100%; height: auto; aspect-ratio: 600 / 1"`,
    );
  });
});

describe("styles", () => {
  it("cannot outrank the document's own, nor measure the window", () => {
    expect(clean(`<p style="width: 900px !important; height: 100vh; min-height:50dvh; color: red">x</p>`)).toBe(
      `<p style="color: red; width: 100%">x</p>`,
    );
  });

  it("written for a page 600 wide give way to the screen", () => {
    expect(clean(`<table width="600" style="width:600px"><tr><td width="400">x</td><td width=80>y</td></tr></table>`)).toBe(
      `<table style="width: 100%"><tbody><tr><td>x</td><td width="80">y</td></tr></tbody></table>`,
    );
  });

  it("are dark on a dark screen, with a light page under what was drawn for one", () => {
    const html = clean(
      `<table bgcolor="#ffffff"><tr><td style="color:#222222;background-color:#eeeeee">x<img src="https://example.com/logo.png"></td></tr></table><font color="#000080">y</font>`,
      { ...SHOW, dark: true },
    );
    const text = /color="(#[0-9a-f]{6})">y/.exec(html)?.[1] ?? "";
    const ground = /bgcolor="(#[0-9a-f]{6})"/.exec(html)?.[1] ?? "";
    expect(contrastRatio(text, ground)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
    expect(html).toContain(`style="background-color: #eeeeee"`);
  });
});

describe("the text of the message", () => {
  it("has its lines, and not what was never text", () => {
    const { text } = sanitizeForPhone(
      `<head><title>t</title><style>p{}</style></head><h1>Hola</h1><p>Uno<br>dos &amp; tres</p><script>x()</script><div>Chau</div>`,
      ASK,
    );
    expect(text).toBe("Hola\nUno\ndos & tres\nChau");
  });
});

describe("the quoted tail", () => {
  it("is found in this output as in the web's", () => {
    const html = clean(
      `<div>Dale, nos vemos el martes a las nueve.</div><div class="gmail_quote"><div>El lun, 21 dic 2026, Ana escribió:</div><blockquote>¿Puede ser el martes?</blockquote></div>`,
    );
    const { visible, quoted } = splitQuotedTail(html);
    expect(visible).toContain("el martes a las nueve.");
    expect(visible).not.toContain("escribió");
    expect(quoted).toContain("¿Puede ser el martes?");
  });
});
