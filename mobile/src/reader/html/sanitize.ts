import { darkAttribute, darkDeclaration } from "@muu/core/mail/html/darkColors";
import { normalizeCid } from "@muu/core/mail/html/cid";
import { ImageLedger, keepsCite } from "@muu/core/mail/html/elementRules";
import { approveLink, misleadingHost, visibleText } from "@muu/core/mail/html/linkText";
import {
  classifyUrl,
  EMAIL_ALLOWED_ATTRIBUTES,
  EMAIL_ALLOWED_TAGS,
  sanitizeStyleValue,
} from "@muu/core/mail/html/policy";
import { defaultTreeAdapter, html as spec, Parser, type DefaultTreeAdapterTypes } from "parse5";

import { imageAddress, isImageAddress } from "./addresses";

/**
 * The phone's sanitizer: layer 2 of the three, over the tree of an HTML5 parser
 * instead of a browser's (packages/core/src/mail/html/policy.ts has the policy
 * and what each refusal is for).
 *
 * # Why this output cannot turn into something else
 *
 * A sanitizer is escaped when a second parser reads its output differently from
 * the first (mutation XSS). Here nothing of the input is copied: the output is
 * written from the tree, and only out of allowed tags, allowed attributes always
 * in quotes, and escaped text. No allowed tag changes how a tokenizer reads what
 * follows it: there is no raw text element among them (`style`, `title`,
 * `textarea`, `noscript`...), and no SVG or MathML. So whoever reads this finds
 * exactly the tags written here, whatever tree it then builds with them.
 * `sanitize.test.ts` checks that by reading every output back.
 *
 * What the browser finds in it is still shown without JavaScript, without a
 * network and under a CSP (modules/muu-mail). Each layer assumes this one fails.
 */

export interface SanitizeOptions {
  /** Remote images may be shown. When false they are counted, listed and left out. */
  readonly remoteImages: boolean;
  /** Whether the message brings this image itself. */
  readonly hasInline: (cid: string) => boolean;
  readonly dark: boolean;
}

/** What image number N of the document is, for whoever fetches it. */
export type ImageSource =
  | { readonly remote: string }
  | { readonly cid: string }
  /** Written inside the message, as a data: address. */
  | { readonly data: string };

export interface PhoneHtml {
  readonly html: string;
  /** The message as text, for when the document cannot be shown. */
  readonly text: string;
  /** By the number in their address. The document itself never says where they are. */
  readonly images: readonly ImageSource[];
  readonly blockedImages: number;
  readonly missingInline: number;
  readonly remoteUrls: readonly string[];
  /** Where its links go, and for each the other host its text shows, if it does. */
  readonly links: ReadonlyMap<string, string | undefined>;
}

/** Deeper than any real message; from here on, only the text is kept. */
const MAX_DEPTH = 200;

/**
 * A few kilobytes of unclosed tags can make an HTML parser build millions of
 * elements. A message that asks for more than this is not shown as HTML.
 */
const MAX_ELEMENTS = 60_000;

const TAGS: ReadonlySet<string> = new Set(EMAIL_ALLOWED_TAGS);
const ATTRIBUTES: ReadonlySet<string> = new Set(EMAIL_ALLOWED_ATTRIBUTES);
const VOID: ReadonlySet<string> = new Set(["br", "col", "hr", "img", "wbr"]);

/** Elements whose content is not the message's text. For any other, only the tag goes. */
const DROPPED_WHOLE: ReadonlySet<string> = new Set([
  "applet", "audio", "embed", "frameset", "iframe", "math", "noembed", "noframes", "noscript",
  "object", "plaintext", "script", "style", "svg", "template", "title", "video", "xmp",
]);

/**
 * What would end a comment or a raw text element, had some parser taken the
 * attribute to be inside one. DOMPurify drops these too: escaping is enough,
 * and this holds if it is ever not.
 */
const ENDS_RAW_TEXT = /--!?>|\]>|<\/(?:iframe|noembed|noframes|noscript|plaintext|script|style|template|textarea|title|xmp)/i;

/** Where a line of text ends. */
const BLOCKS: ReadonlySet<string> = new Set([
  "address", "article", "aside", "blockquote", "br", "center", "dd", "div", "dl", "dt", "figcaption", "figure",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
  "table", "tr", "ul",
]);

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.ChildNode;

interface Visit {
  readonly node: Node;
  readonly depth: number;
  /** The colour the message put behind this, as the message says it. */
  readonly ground: string;
  /** Inside something not displayed. */
  readonly hidden: boolean;
}

/** Throws for a document no parser should have to finish. The caller shows text then. */
export function sanitizeForPhone(source: string, options: SanitizeOptions): PhoneHtml {
  const reader = new Reader();
  reader.read(source, true);
  return write(reader.body, options);
}

/** How much of a message is read between two looks at the screen. */
const PIECE = 4096;

/**
 * The same, letting go of the thread every few milliseconds: on a small phone a
 * long message takes over a second, and the buttons have to answer meanwhile.
 * `pause` rejects to give it up.
 */
export async function sanitizeInPieces(
  source: string,
  options: SanitizeOptions,
  pause: () => Promise<void>,
): Promise<PhoneHtml> {
  const reader = new Reader();
  for (let at = 0; at < source.length; at += PIECE) {
    reader.read(source.slice(at, at + PIECE), false);
    await pause();
  }
  reader.read("", true);
  return write(reader.body, options);
}

export interface QuotableHtml {
  readonly html: string;
  readonly text: string;
  /** Parts of the message its HTML shows, by content-id: they have to go with it. */
  readonly cids: ReadonlySet<string>;
}

/**
 * The same cleaning for a message that is going to be sent again, quoted or
 * forwarded, under the name of whoever sends it. It keeps the design it came
 * with: nothing is made for a phone's screen, and images keep their own address.
 * Those that only tell their owner that the message was opened are left out:
 * they would do it with the next reader too.
 *
 * It is written from the tree, so everything it opens it closes, and nothing of
 * it can end the quotation it is put in.
 */
export function sanitizeForSending(source: string, hasInline: (cid: string) => boolean): QuotableHtml {
  const reader = new Reader();
  reader.read(source, true);
  const { html, text, images } = write(reader.body, { remoteImages: true, hasInline, dark: false }, true);
  return { html, text, cids: new Set(images.flatMap((image) => ("cid" in image ? [image.cid] : []))) };
}

function write(body: Element | undefined, options: SanitizeOptions, asItWas = false): PhoneHtml {
  const images: ImageSource[] = [];
  const addresses = new Map<string, string>();
  const addressOf = (key: string, image: ImageSource): string => {
    const known = addresses.get(key) ?? imageAddress(images.push(image) - 1);
    addresses.set(key, known);
    return known;
  };
  const ledger = new ImageLedger({
    allowRemoteImages: options.remoteImages,
    proxiedUrlFor: (url) => addressOf(url, { remote: url }),
    inlineImageFor: (cid) => (options.hasInline(cid) ? addressOf(`cid:${cid}`, { cid }) : undefined),
    accepts: { proxied: isImageAddress, inline: isImageAddress },
  });

  // One written inside the message is a number like any other: its size is
  // looked at before it is drawn.
  const numbered = (src: string): string | undefined =>
    classifyUrl(src) === "data-image" ? addressOf(src, { data: src.trim() }) : ledger.resolve(src);
  const kept = (src: string): string | undefined => {
    if (numbered(src) === undefined) return undefined;
    switch (classifyUrl(src)) {
      case "web":
        return new URL(src).href;
      case "cid":
        return `cid:${encodeURI(normalizeCid(src))}`;
      default:
        return src.trim();
    }
  };
  const imageOf = asItWas ? kept : numbered;
  const links = new Map<string, string | undefined>();

  const out: string[] = [];
  const text: string[] = [];
  // A stack and not recursion: the message decides how deep it goes.
  const pending: (Visit | string)[] = visits(body, 0, "#ffffff", false);
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (typeof item === "string") {
      out.push(item);
      if (BLOCKS.has(item.slice(2, -1))) text.push("\n");
      continue;
    }
    const { node, depth, hidden } = item;
    if (node.nodeName === "#text") {
      const { value } = node as DefaultTreeAdapterTypes.TextNode;
      out.push(escapeText(value));
      if (!hidden) text.push(value.replace(/\s+/g, " "));
      continue;
    }
    if (!("tagName" in node) || node.namespaceURI !== spec.NS.HTML || DROPPED_WHOLE.has(node.tagName)) continue;
    const { tagName } = node;
    if (BLOCKS.has(tagName)) text.push("\n");
    if (!TAGS.has(tagName) || depth > MAX_DEPTH) {
      stack(pending, visits(node, depth, item.ground, hidden));
      continue;
    }
    const attributes = new Map(node.attrs.map(({ name, value }) => [name, value]));
    if (tagName === "img" && isBeacon(attributes, hidden)) continue;
    const link = tagName === "a" ? approveLink(attributes.get("href") ?? "") : undefined;
    attributes.delete("href");
    if (link !== undefined) {
      attributes.set("href", link.address);
      links.set(link.address, links.get(link.address) ?? misleadingHost(textOf(node), link));
    }
    const style = readStyle(attributes.get("style") ?? "");
    out.push(openingTag(tagName, attributes, style, item, imageOf, asItWas ? "asItWas" : options.dark ? "dark" : "light"));
    if (VOID.has(tagName)) continue;
    pending.push(`</${tagName}>`);
    stack(
      pending,
      visits(
        node,
        depth + 1,
        style.get("background-color") ?? style.get("background") ?? attributes.get("bgcolor") ?? item.ground,
        hidden || style.get("display") === "none",
      ),
    );
  }

  return {
    html: out.join(""),
    text: text
      .join("")
      .replace(/ *\n[ \n]*/g, "\n")
      .trim(),
    images,
    blockedImages: ledger.blocked,
    missingInline: ledger.droppedInline,
    remoteUrls: ledger.remoteUrls,
    links,
  };
}

/** One by one: a function takes only so many arguments, and a message can have more. */
function stack<T>(pending: T[], more: readonly T[]): void {
  for (const one of more) pending.push(one);
}

/** Last first, for the stack. */
const visits = (parent: { readonly childNodes: readonly Node[] } | undefined, depth: number, ground: string, hidden: boolean): Visit[] =>
  (parent?.childNodes ?? []).map((node) => ({ node, depth, ground, hidden })).reverse();

/** An HTML5 parser that can be fed piece by piece, and stops at {@link MAX_ELEMENTS}. */
class Reader {
  private elements = 0;
  private readonly parser = new Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap>({
    // As the WebView, which runs none: `noscript` is markup for both.
    scriptingEnabled: false,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement: (...args) => {
        this.elements += 1;
        if (this.elements > MAX_ELEMENTS) throw new Error("The message asks for too many elements.");
        return defaultTreeAdapter.createElement(...args);
      },
    },
  });

  read(piece: string, last: boolean): void {
    this.parser.tokenizer.write(piece, last);
  }

  get body(): Element | undefined {
    const root = this.parser.document.childNodes.find((node): node is Element => node.nodeName === "html");
    return root?.childNodes.find((node): node is Element => node.nodeName === "body");
  }
}

type Style = ReadonlyMap<string, string>;

/**
 * Units of the window's height. The view is as tall as its document, so a
 * document as tall as its view would never stop growing.
 */
const VIEWPORT_HEIGHT = /\d(?:[sld]?v(?:h|b|min|max))\b/i;

/**
 * What the policy lets through, less what a phone cannot have. No declaration
 * keeps its `!important`, so that the ones of the document (document.ts), which
 * hold the message to the width of the screen, have the last word.
 */
function readStyle(raw: string): Style {
  const kept = new Map<string, string>();
  for (const declaration of sanitizeStyleValue(raw).split("; ")) {
    const colon = declaration.indexOf(": ");
    const value = declaration.slice(colon + 2).replace(/\s*!\s*important\s*$/i, "");
    if (colon > 0 && value !== "" && !value.includes("!") && !VIEWPORT_HEIGHT.test(value)) {
      const property = declaration.slice(0, colon);
      // The last one wins, and in the order it was written.
      kept.delete(property);
      kept.set(property, value);
    }
  }
  return kept;
}

function openingTag(
  tag: string,
  attributes: ReadonlyMap<string, string>,
  style: Style,
  { ground }: Visit,
  imageOf: (src: string) => string | undefined,
  look: "light" | "dark" | "asItWas",
): string {
  const dark = look === "dark";
  let out = `<${tag}`;
  const write = (name: string, value: string | undefined): void => {
    if (value !== undefined) out += ` ${name}="${escapeAttribute(value)}"`;
  };
  const cell = tag === "td" || tag === "th" || tag === "col";
  const wide = look !== "asItWas" && (pixels(style.get("width") ?? attributes.get("width")) ?? 0) >= (cell ? WIDE_CELL : WIDE);
  for (const [name, value] of attributes) {
    if (wide && name === "width") continue;
    if (!ATTRIBUTES.has(name) || ENDS_RAW_TEXT.test(value)) continue;
    switch (name) {
      case "style":
        break;
      case "href":
        // Already the address of approveLink: the WebView gets no chance to read
        // another host in what the sender wrote.
        write(name, value);
        break;
      case "src":
        if (tag === "img") write(name, imageOf(value));
        break;
      case "cite":
        if (keepsCite(value)) write(name, value);
        break;
      case "bgcolor":
        write(name, dark ? darkAttribute(value, "ground") : value);
        break;
      case "color":
        write(name, dark ? darkAttribute(value, "text") : value);
        break;
      default:
        write(name, value);
    }
  }
  const css = [...style].flatMap(([property, value]) => {
    if (wide && property === "width") return [];
    const kept = dark ? darkDeclaration(property, value) : value;
    return kept === undefined ? [] : [`${property}: ${kept}`];
  });
  if (wide && !cell) css.push("width: 100%");
  if (tag === "img" && look !== "asItWas") css.push(...imageStyle(attributes, style, ground, dark));
  if (css.length > 0) write("style", css.join("; "));
  return `${out}>`;
}

/** At each end of the text of a link. */
const LINK_TEXT = 4000;

/**
 * What a link says, as somebody reads it: an address is looked for in it. Of a
 * very long one, how it begins and how it ends, which is what is seen of it.
 */
function textOf(link: Element): string {
  let start = "";
  let end = "";
  const add = (more: string): void => {
    // One space is all that is seen of a hundred, in one element or in many.
    const text = (end || start).endsWith(" ") ? more.replace(/^ /, "") : more;
    const room = LINK_TEXT - start.length;
    start += text.slice(0, Math.max(0, room));
    end = (end + text.slice(Math.max(0, room))).slice(-LINK_TEXT);
  };
  const pending: Node[] = [...link.childNodes].reverse();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.nodeName === "#text") add(visibleText((node as DefaultTreeAdapterTypes.TextNode).value));
    else if ("childNodes" in node) {
      if (BLOCKS.has(node.nodeName)) add(" ");
      stack(pending, [...node.childNodes].reverse());
    }
  }
  return start + end;
}

/**
 * From here on, a width is the one of the page the message was written for: a
 * table of 600 pixels inside another one, which a stylesheet cannot make
 * narrower. It becomes the width there is, and its cells share it. The same for
 * an image: until it arrives nothing can make it narrower, and the page that did
 * not fit then stays small for good.
 */
const WIDE = 300;
/** Two columns of 260 do not fit either. */
const WIDE_CELL = 120;

/** Pixels, from an attribute or a declaration. */
const pixels = (value: string | undefined): number | undefined => {
  const digits = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/i.exec(value ?? "")?.[1];
  return digits === undefined ? undefined : Number(digits);
};

/**
 * An image made not to be seen only tells its owner that the message was opened.
 * It is not even asked for through the proxy, nor counted.
 */
function isBeacon(attributes: ReadonlyMap<string, string>, hidden: boolean): boolean {
  const style = readStyle(attributes.get("style") ?? "");
  const width = pixels(style.get("width") ?? attributes.get("width"));
  const height = pixels(style.get("height") ?? attributes.get("height"));
  return (
    hidden ||
    style.get("display") === "none" ||
    style.get("visibility") === "hidden" ||
    (width !== undefined && width <= 2 && height !== undefined && height <= 2)
  );
}

/** Ours, not the sender's: written after the policy, and only for the phone. */
function imageStyle(
  attributes: ReadonlyMap<string, string>,
  style: Style,
  ground: string,
  dark: boolean,
): readonly string[] {
  const own: string[] = [];
  const width = pixels(style.get("width") ?? attributes.get("width"));
  const height = pixels(style.get("height") ?? attributes.get("height"));
  // One that has to shrink keeps the shape the message gave it, not the file's:
  // a line 600 wide and 1 tall is usually a square dot stretched.
  if (width !== undefined && height !== undefined && width > 0 && height > 0) {
    own.push("height: auto", `aspect-ratio: ${width} / ${height}`);
  } else if (height !== undefined) {
    own.push("object-fit: contain");
  }
  // A logo drawn for white paper goes on white paper: a black one with a
  // transparent ground would be gone.
  if (dark && !style.has("background") && !style.has("background-color") && (height ?? 99) > 8) {
    const [paper] = sanitizeStyleValue(`background-color: ${ground}`).split("; ");
    own.push(paper === undefined || paper === "" ? "background-color: #ffffff" : paper);
  }
  return own;
}

const escapeText = (value: string): string =>
  value.replace(/[&<>\u00a0]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char] ?? "&nbsp;");

const escapeAttribute = (value: string): string => escapeText(value).replaceAll('"', "&quot;");
