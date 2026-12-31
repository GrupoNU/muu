import { foldForMatch } from "@muu/core/mail/addressIndex";
import { hasHighlight, parseSnippet, type SearchSnippet, type SnippetSegment } from "@muu/core/mail/snippet";
import { displaySubject } from "@muu/core/mail/threading";

export type Pieces = readonly SnippetSegment[];

/** What a row says of a result, with its words marked. What has none is as in any other list. */
export interface Marked {
  readonly subject?: Pieces | undefined;
  readonly preview?: Pieces | undefined;
}

/** A row has one line of preview: a word that is further in would not be seen. */
const NEAR = 26;

export function markedOf(found: SearchSnippet | undefined): Marked {
  const pieces = (raw: string | undefined): Pieces | undefined => {
    const parts = parseSnippet(raw?.replace(/\s+/g, " "));
    return hasHighlight(parts) ? parts : undefined;
  };
  return { subject: pieces(displaySubject(found?.subject)), preview: startingNear(pieces(found?.preview)) };
}

function startingNear(parts: Pieces | undefined): Pieces | undefined {
  const [first, ...others] = parts ?? [];
  if (first === undefined || first.isMatch || first.text.length <= NEAR) return parts;
  const cut = first.text.indexOf(" ", first.text.length - NEAR) + 1;
  return [{ text: `…${first.text.slice(cut)}`, isMatch: false }, ...others];
}

export const plain = (parts: Pieces): string => parts.map(({ text }) => text).join("");

/** The part of a suggestion that somebody typed, at the start of a word. */
export function typedIn(text: string, typed: string): Pieces {
  const letters = Array.from(text);
  // One place for each letter, whatever its accents.
  const folded = letters.map((letter) => foldForMatch(letter).slice(0, 1) || " ").join("");
  const wanted = foldForMatch(typed.trim());
  const at = wanted === "" ? -1 : ` ${folded}`.search(new RegExp(`[\\s,._@-]${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  if (at < 0) return [{ text, isMatch: false }];
  return [
    { text: letters.slice(0, at).join(""), isMatch: false },
    { text: letters.slice(at, at + wanted.length).join(""), isMatch: true },
    { text: letters.slice(at + wanted.length).join(""), isMatch: false },
  ].filter((part) => part.text !== "");
}
