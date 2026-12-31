import type { Email, EmailBodyPart } from "@muu/core/mail/types";

/** The most of a message that can be searched, in letters (docs/specs/L2-mobile-store.md §9). */
export const MOST_TEXT = 32 * 1024;
/** No more than this is looked at of any piece: most of it may be spaces, or marks that nobody sees. */
const ENOUGH = 4 * MOST_TEXT;

/** Markup without end is not read to its end: this goes on the thread of the screen. */
export const MOST_TAGS = 20_000;

/** Between these there is no space: "fac<b>tura</b>" is one word. */
const INLINE = new Set(["a", "abbr", "b", "bdi", "bdo", "big", "cite", "code", "del", "em", "font", "i", "ins", "kbd", "mark", "q", "s", "small", "span", "strike", "strong", "sub", "sup", "tt", "u", "wbr"]);
/** What they have inside is not text. */
const SILENT = new Set(["head", "script", "style", "template", "title"]);

/** The names that a mail program writes for letters: those of Latin-1, in the order of their numbers from 192. */
const LETTERS =
  "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const NAMED = new Map<string, string>([
  ...LETTERS.split(" ").map((name, n): [string, string] => [name, String.fromCharCode(192 + n)]),
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "], ["shy", ""], ["zwnj", ""], ["zwj", ""],
]);

/**
 * The words of a message, to look for them. It is not for showing: nothing here is drawn, so
 * nothing here cleans. It comes from anybody, so it goes through it once and never back.
 *
 * All of its texts, because the one that has the words may not be the one that is read; and
 * first the one that the reader shows (reader/content.ts). `rest`: between one part and the
 * next, for whatever else the thread of the screen has to do.
 */
export async function plainText({ textBody = [], htmlBody = [], bodyValues = {} }: Pick<Email, "textBody" | "htmlBody" | "bodyValues">, rest: () => Promise<void> = () => Promise.resolve()): Promise<string> {
  const valueOf = ({ partId }: EmailBodyPart): string => bodyValues[partId ?? ""]?.value ?? "";
  const isDesigned = htmlBody.some((part) => part.type === "text/html" && valueOf(part).trim() !== "");
  const parts = new Map([...(isDesigned ? [...htmlBody, ...textBody] : [...textBody, ...htmlBody])].map((part) => [part.partId, part]));
  const texts = new Set<string>();
  let length = 0;
  let seen = 0;
  for (const part of parts.values()) {
    if (length >= MOST_TEXT) break;
    if ((seen += 1) > 1) await rest();
    const value = valueOf(part);
    const text = (part.type === "text/html" ? textOfHtml(value) : value.slice(0, ENOUGH)).replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim();
    if (text === "" || texts.has(text)) continue;
    texts.add(text);
    length += text.length + 1;
  }
  return [...texts].join(" ").slice(0, MOST_TEXT);
}

export function textOfHtml(html: string): string {
  let text = "";
  let from = 0;
  for (let tags = 0; tags < MOST_TAGS && from < html.length && text.length < ENOUGH; tags += 1) {
    const open = html.indexOf("<", from);
    const end = Math.min(open < 0 ? html.length : open, from + ENOUGH - text.length);
    text += decoded(html.slice(from, end));
    if (end !== open) break;
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close < 0) break;
      from = close + 3;
      continue;
    }
    const name = /^<[/!?]?([a-zA-Z][a-zA-Z0-9:-]{0,30})/.exec(html.slice(open, open + 34))?.[1]?.toLowerCase();
    if (name === undefined) {
      text += "<";
      from = open + 1;
      continue;
    }
    from = endOfTag(html, open);
    if (SILENT.has(name) && html[open + 1] !== "/") {
      const close = new RegExp(`</${name}`, "gi");
      close.lastIndex = from;
      from = close.exec(html)?.index ?? html.length;
    } else if (!INLINE.has(name)) text += " ";
  }
  return text.replace(/\s+/g, " ");
}

/** After its ">", that inside of quotes is not one. With no end, there is no more text. */
function endOfTag(html: string, open: number): number {
  let quote = "";
  for (let at = open + 1; at < html.length; at += 1) {
    const letter = html[at] ?? "";
    if (quote !== "") quote = letter === quote ? "" : quote;
    else if (letter === ">") return at + 1;
    else if (letter === '"' || letter === "'") quote = letter;
  }
  return html.length;
}

const decoded = (text: string): string =>
  text.replace(/&(?:#(\d{1,9})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (whole, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED.get(name) ?? whole;
    const code = decimal === undefined ? parseInt(hex ?? "", 16) : Number(decimal);
    return code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
  });
