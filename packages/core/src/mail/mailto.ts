/**
 * A message that somebody else begins: a `mailto:` link of a page (RFC 6068), or
 * another program of the phone that shares something.
 *
 * Whoever writes it is a stranger, so it can fill five things and no more: To, Cc,
 * Bcc, the subject and the body. A header or a file named in a link is ignored
 * (RFC 6068 §4 and §7). It only ever becomes a draft on the screen: nothing here
 * decides that a message is sent.
 */

import { parseAddress, splitAddressList } from "./addresses";

export interface OutsideMessage {
  /** Addresses alone. Some may not be one: they are shown, marked, for the person to correct. */
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  /** One line. */
  readonly subject: string;
  /** Text, with its line breaks as \n. */
  readonly body: string;
  /** Something did not fit, and the person has to know. */
  readonly cut: boolean;
}

/**
 * What a stranger can put in a message, at most. The body has to be drawn in a field of the
 * phone: with a hundred thousand letters in one word, it stopped answering.
 */
export const OUTSIDE_MOST = { people: 100, address: 320, subject: 1_000, body: 20_000, word: 2_000, link: 200_000, fields: 100 } as const;

/** The two halves of a link: who it is for, and its fields, still encoded. `most`: no more of them are looked at. */
export function splitMailto(uri: string, most?: number): { readonly path: string; readonly fields: readonly (readonly [string, string])[] } | undefined {
  if (!/^mailto:/i.test(uri)) return undefined;
  const rest = uri.slice("mailto:".length);
  const at = rest.indexOf("?");
  if (at < 0) return { path: rest, fields: [] };
  const fields = rest
    .slice(at + 1)
    .split("&", most)
    .flatMap((pair) => {
      const equals = pair.indexOf("=");
      return equals < 0 ? [] : [[pair.slice(0, equals).toLowerCase(), pair.slice(equals + 1)] as const];
    });
  return { path: rest.slice(0, at), fields };
}

/** `decodeURIComponent` that returns the input rather than throwing on `%zz`. */
export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** In an address "+" is itself. In words it is a space, as in the links that forms make. */
const words = (value: string): string => safeDecode(value.replace(/\+/g, " "));

/** The end of a letter that is written with several numbers, and lost some. One that is left whole costs nothing. */
const HALF = /(?:%[c-f][0-9a-f](?:%[89ab][0-9a-f])*)?(?:%[0-9a-f]?)?$/i;

/** The message a link begins, or undefined when it is not a `mailto:`. One without anybody is good: the person says who. */
export function parseMailto(uri: string): OutsideMessage | undefined {
  const isLong = uri.length > OUTSIDE_MOST.link;
  // Before anything reads it: whoever wrote the link chose its length.
  const read = isLong ? uri.slice(0, OUTSIDE_MOST.link).replace(HALF, "") : uri;
  const known = splitMailto(read, OUTSIDE_MOST.fields + 1);
  if (known === undefined) return undefined;
  const parts = { path: known.path, fields: known.fields.slice(0, OUTSIDE_MOST.fields) };
  const all = (name: string): readonly string[] => parts.fields.flatMap(([key, value]) => (key === name ? [value] : []));
  const message = outsideMessage({
    to: [parts.path, ...all("to")].map(safeDecode),
    cc: all("cc").map(safeDecode),
    bcc: all("bcc").map(safeDecode),
    subject: words(all("subject")[0] ?? ""),
    body: all("body").map(words).join("\n"),
  });
  return isLong || known.fields.length > parts.fields.length ? { ...message, cut: true } : message;
}

export interface OutsideFields {
  /** Each one may hold several addresses. */
  readonly to?: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly subject?: string;
  readonly body?: string;
}

/** Makes what a stranger wrote fit to be in a draft, whatever is in it. */
export function outsideMessage({ to = [], cc = [], bcc = [], subject = "", body = "" }: OutsideFields): OutsideMessage {
  let cut = false;
  const upTo = (text: string, most: number): string => {
    if (text.length > most) cut = true;
    const eased = ease(whole(text.slice(0, most)));
    if (eased.isLess) cut = true;
    return eased.text;
  };
  const seen = new Set<string>();
  const people = (lists: readonly string[]): readonly string[] =>
    lists.flatMap((list) => splitAddressList(oneLine(list))).flatMap((token) => {
      // Not the name: a stranger would write the address of somebody else in it.
      const { email } = parseAddress(token);
      const key = email.toLowerCase();
      if (email === "" || seen.has(key)) return [];
      if (seen.size >= OUTSIDE_MOST.people || email.length > OUTSIDE_MOST.address) {
        cut = true;
        return [];
      }
      seen.add(key);
      return [whole(email)];
    });
  return {
    to: people(to),
    cc: people(cc),
    bcc: people(bcc),
    subject: upTo(visible(oneLine(subject)).trim(), OUTSIDE_MOST.subject),
    body: upTo(lines(body), OUTSIDE_MOST.body),
    // Last: the ones above say it.
    cut,
  };
}

/** A line break in a header would begin another one. */
// eslint-disable-next-line no-control-regex -- control characters are what has to go.
const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");

/** Characters that nobody sees, and those that turn the ones after them around. Between two faces, one makes them a family. */
const visible = (text: string): string =>
  text
    .replace(/(?!\u200d)\p{Cf}|[\u115f\u1160\u2800\u3164\uffa0]|\u034f|\u17b4|\u17b5|[\u180b-\u180f]/gu, "")
    .replace(/(?<![\ufe0f\u{1f000}-\u{1faff}\u2600-\u27bf])\u200d|\u200d(?![\u{1f000}-\u{1faff}\u2600-\u27bf])/gu, "");

const lines = (text: string): string =>
  text
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    // eslint-disable-next-line no-control-regex -- and the same here, but for the line and the tab.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Without halves of a character, such as the one that a cut leaves. */
const whole = (text: string): string => text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");

/** What goes on the letter before it: marks, those that are not seen, and the colours of a face. */
const ON_THE_LAST = /[\p{M}\p{Cf}\u{1f3fb}-\u{1f3ff}]/u;
/** A line can end after these. In Chinese and Japanese, anywhere. */
const LINE_ENDS = /[ \t\n\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u{20000}-\u{3ffff}]/u;
const JOINER = "\u200d";
/** So many on one letter. A family of four people has ten, and no language comes near. */
const MOST_ON_ONE = 16;

/**
 * What draws a text pays for each letter with all that is on it, and for each word whole. A
 * word that has no end goes on in another line, and nothing of it is lost. A heap of marks is.
 */
function ease(text: string): { readonly text: string; readonly isLess: boolean } {
  let out = "";
  let isLess = false;
  let word = 0;
  let heap = 0;
  let isJoined = false;
  for (const char of text) {
    const isOnLast = char > "\u00ac" && ON_THE_LAST.test(char);
    if (isOnLast && heap >= MOST_ON_ONE) {
      isLess = true;
      isJoined = false;
      continue;
    }
    heap = isOnLast || (isJoined && heap < MOST_ON_ONE) ? heap + 1 : 0;
    if (LINE_ENDS.test(char)) word = 0;
    else if (heap === 0 && word + char.length > OUTSIDE_MOST.word - 2 * MOST_ON_ONE) {
      out += "\n";
      word = char.length;
    } else word += char.length;
    isJoined = char === JOINER;
    out += char;
  }
  return { text: out, isLess };
}
