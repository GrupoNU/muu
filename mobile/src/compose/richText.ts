import { escapeHtml } from "@muu/core/mail/quoting";
import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from "parse5";

/**
 * What the person writes: text, and which parts of it look different.
 *
 * It is not HTML on purpose. The editor (modules/muu-write) gets this and gives
 * this back, so no markup, ours or a stranger's, is ever read by it. The HTML
 * that is sent is written here, out of escaped text and a fixed set of tags.
 */
export interface RichText {
  readonly text: string;
  readonly spans: readonly Span[];
}

export const STYLES = ["bold", "italic", "underline", "link", "color", "bullet"] as const;
export type Style = (typeof STYLES)[number];

/** From `start` up to `end`, in the units of a string. A bullet covers whole lines. */
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly style: Style;
  /** The address of a link; the colour, as #rrggbb. */
  readonly value?: string;
}

export const plain = (text: string): RichText => ({ text, spans: [] });
export const isBlank = ({ text }: RichText): boolean => text.trim() === "";

/** Text colours that are read on white paper, which is where a message is read. */
export const TEXT_COLORS = ["#c02b3f", "#96601a", "#12704a", "#1c5a92", "#6b3fa0", "#5c6273"] as const;

/**
 * The address a person typed for a link, or undefined for one that would not
 * open in the reader either.
 */
export function linkAddress(typed: string): string | undefined {
  const trimmed = typed.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return undefined;
  const address = /^(?:https?:\/\/|mailto:|tel:)/i.test(trimmed)
    ? trimmed
    : /^[^@/]+@[^@/]+\.[^@/]+$/.test(trimmed)
      ? `mailto:${trimmed}`
      : `https://${trimmed}`;
  try {
    const url = new URL(address);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.hostname.includes(".") || url.hostname === "localhost"
        ? url.href
        : undefined
      : url.href;
  } catch {
    return undefined;
  }
}

/** Whatever the editor said, as something the rest can rely on. */
export function readRichText(raw: unknown): RichText {
  if (typeof raw !== "object" || raw === null) return plain("");
  const { text, spans } = raw as { readonly text?: unknown; readonly spans?: unknown };
  if (typeof text !== "string") return plain("");
  const list = Array.isArray(spans) ? (spans as readonly Partial<Span>[]) : [];
  return {
    text,
    spans: list.flatMap(({ start, end, style, value }) => {
      if (typeof start !== "number" || typeof end !== "number" || style === undefined || !STYLES.includes(style)) return [];
      const from = Math.max(0, Math.min(start, text.length));
      const to = Math.max(from, Math.min(end, text.length));
      if (from === to && style !== "bullet") return [];
      return [{ start: from, end: to, style, ...(typeof value === "string" ? { value } : {}) }];
    }),
  };
}

const LINK = /^(?:https?:|mailto:|tel:)/i;
const COLOR = /^#[0-9a-f]{6}$/i;

/** Outside in, and always in this order: what is opened last is closed first. */
const TAGS: readonly { readonly style: Style; readonly open: (value: string) => string; readonly close: string }[] = [
  { style: "link", open: (value) => `<a href="${escapeHtml(value)}">`, close: "</a>" },
  { style: "color", open: (value) => `<span style="color: ${value}">`, close: "</span>" },
  { style: "bold", open: () => "<b>", close: "</b>" },
  { style: "italic", open: () => "<i>", close: "</i>" },
  { style: "underline", open: () => "<u>", close: "</u>" },
];

const isGood = ({ style, value = "" }: Span): boolean =>
  style === "link" ? LINK.test(value) : style === "color" ? COLOR.test(value) : true;

function lineToHtml(text: string, from: number, to: number, spans: readonly Span[]): string {
  const mine = spans.filter((span) => span.style !== "bullet" && span.start < to && span.end > from && isGood(span));
  const cuts = [...new Set([from, to, ...mine.flatMap(({ start, end }) => [Math.max(from, start), Math.min(to, end)])])].sort(
    (a, b) => a - b,
  );
  let out = "";
  for (const [index, start] of cuts.entries()) {
    const end = cuts[index + 1];
    if (end === undefined) break;
    const used = TAGS.flatMap((tag) => {
      const span = mine.find((one) => one.style === tag.style && one.start <= start && one.end >= end);
      return span === undefined ? [] : [{ tag, value: span.value ?? "" }];
    });
    // Two spaces, or one at the edge of a tag, would be lost.
    const piece = escapeHtml(text.slice(start, end)).replace(/ {2,}|^ | $/g, (spaces) => "&nbsp;".repeat(spaces.length));
    out += used.map(({ tag, value }) => tag.open(value)).join("") + piece + used.map(({ tag }) => tag.close).reverse().join("");
  }
  return out;
}

interface Line {
  readonly start: number;
  readonly end: number;
  readonly bullet: boolean;
}

function linesOf({ text, spans }: RichText): readonly Line[] {
  const bullets = spans.filter(({ style }) => style === "bullet");
  let start = 0;
  return text.split("\n").map((line) => {
    const from = start;
    const end = from + line.length;
    start = end + 1;
    return { start: from, end, bullet: bullets.some((span) => span.start <= from && span.end >= from && (span.end > from || line === "")) };
  });
}

export function toHtml(rich: RichText): string {
  let out = "";
  let inList = false;
  for (const { start, end, bullet } of linesOf(rich)) {
    if (bullet !== inList) out += bullet ? "<ul>" : "</ul>";
    inList = bullet;
    const line = lineToHtml(rich.text, start, end, rich.spans) || "<br>";
    out += bullet ? `<li>${line}</li>` : `<div>${line}</div>`;
  }
  return out + (inList ? "</ul>" : "");
}

/** For the text version of the message: links show where they go. */
export function toText(rich: RichText): string {
  return linesOf(rich)
    .map(({ start, end, bullet }) => {
      let line = "";
      let at = start;
      const links = rich.spans
        .filter((span) => span.style === "link" && span.start < end && span.end > start && isGood(span))
        .sort((a, b) => a.start - b.start);
      for (const link of links) {
        const to = Math.min(link.end, end);
        const said = rich.text.slice(Math.max(link.start, start), to);
        const address = (link.value ?? "").replace(/^(?:mailto|tel):/i, "");
        const same = address.replace(/^https?:\/\/|\/$/g, "") === said.replace(/^https?:\/\/|\/$/g, "");
        line += rich.text.slice(at, to) + (same || to < link.end ? "" : ` <${address}>`);
        at = to;
      }
      return (bullet ? "- " : "") + line + rich.text.slice(at, end);
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// and back, for a draft that was written somewhere else
// ---------------------------------------------------------------------------

type Node = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

const BLOCKS = new Set(["address", "article", "blockquote", "center", "dd", "div", "dl", "dt", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "ol", "p", "pre", "section", "table", "tr", "ul"]);
/** Whose looks the editor cannot keep, though it keeps their words. */
const LOSES = new Set(["blockquote", "center", "code", "dl", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "img", "ol", "pre", "s", "strike", "sub", "sup", "table"]);

export interface ReadBack {
  readonly rich: RichText;
  /** Some of its looks do not fit in the editor. The words are all there. */
  readonly simplified: boolean;
}

/** Reads HTML that sanitizeForSending already cleaned. */
export function fromHtml(html: string): ReadBack {
  const document = parse(html);
  const root = document.childNodes.find((node): node is Element => node.nodeName === "html");
  const body = root?.childNodes.find((node): node is Element => node.nodeName === "body");
  let text = "";
  let simplified = false;
  const spans: { start: number; end: number; style: Style; value?: string }[] = [];
  const breakLine = (): void => {
    if (text !== "" && !text.endsWith("\n")) text += "\n";
  };

  const read = (node: Node, inPre: boolean): void => {
    if (defaultTreeAdapter.isTextNode(node)) {
      let value = inPre ? node.value : node.value.replace(/[ \t\r\n]+/g, " ");
      if (!inPre && (text === "" || text.endsWith("\n"))) value = value.replace(/^ /, "");
      text += value.replaceAll("\u00a0", " ");
      return;
    }
    if (!("tagName" in node)) return;
    const { tagName } = node;
    if (tagName === "br") {
      text += "\n";
      return;
    }
    if (LOSES.has(tagName)) simplified = true;
    const block = BLOCKS.has(tagName);
    if (block) breakLine();
    const start = text.length;
    for (const child of node.childNodes) read(child, inPre || tagName === "pre");
    const attribute = (name: string): string => node.attrs.find((one) => one.name === name)?.value ?? "";
    const css = attribute("style").toLowerCase();
    const end = text.length;
    const add = (style: Style, value?: string): void => {
      if (end > start || style === "bullet") spans.push({ start, end, style, ...(value === undefined ? {} : { value }) });
    };
    if (tagName === "b" || tagName === "strong" || /font-weight:\s*(?:bold|[6-9]00)/.test(css)) add("bold");
    if (tagName === "i" || tagName === "em" || /font-style:\s*italic/.test(css)) add("italic");
    if (tagName === "u" || /text-decoration[^;]*underline/.test(css)) add("underline");
    if (tagName === "a" && LINK.test(attribute("href"))) add("link", attribute("href"));
    const color = /(?:^|;)\s*color:\s*(#[0-9a-f]{6})\b/.exec(css)?.[1] ?? (COLOR.test(attribute("color")) ? attribute("color").toLowerCase() : undefined);
    if (color !== undefined && color !== "#000000") add("color", color);
    if (/background|font-family|font-size|text-align/.test(css)) simplified = true;
    if (!block) return;
    if (tagName === "li") add("bullet");
    // An empty paragraph is a blank line. One that only holds a <br> already made it.
    if (text.length === start) text += "\n";
    else breakLine();
  };
  for (const child of body?.childNodes ?? []) read(child, false);

  const trimmed = text.replace(/\n+$/, "");
  return {
    simplified,
    rich: readRichText({ text: trimmed, spans: spans.filter(({ start }) => start <= trimmed.length) }),
  };
}
