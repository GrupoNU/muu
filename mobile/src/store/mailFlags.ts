/** The keywords that a row paints, as bits of `message.flags`. They are in the files of people's phones: never renumbered. */
export const KEYWORD_FLAGS = { $seen: 1, $flagged: 2, $answered: 4, $forwarded: 8, $draft: 16 } as const satisfies Readonly<Record<string, number>>;
export const HAS_ATTACHMENT = 32;

/**
 * The keywords that go to the table `label`: those that are not a bit, and the star, which is
 * a view of its own and has to be walked without looking at every message.
 */
export const filterKeywords = (keywords: Readonly<Record<string, boolean>> = {}): readonly string[] =>
  Object.keys(keywords).filter((keyword) => keywords[keyword] === true && (keyword === "$flagged" || !(keyword in KEYWORD_FLAGS)));
