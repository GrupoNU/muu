/** The keywords that a row paints, as bits of `message.flags`. They are in the files of people's phones: never renumbered. */
export const KEYWORD_FLAGS = { $seen: 1, $flagged: 2, $answered: 4, $forwarded: 8, $draft: 16 } as const satisfies Readonly<Record<string, number>>;
export const HAS_ATTACHMENT = 32;

/** A keyword is whatever somebody wrote, and `in` finds what every object has: "constructor". */
export const isFlag = (keyword: string): keyword is keyof typeof KEYWORD_FLAGS => Object.hasOwn(KEYWORD_FLAGS, keyword);

/**
 * The keywords that go to the table `label`: those that are not a bit, and the star, which is
 * a view of its own and has to be walked without looking at every message.
 */
export const filterKeywords = (keywords: Readonly<Record<string, boolean>> = {}): readonly string[] =>
  Object.keys(keywords).filter((keyword) => keywords[keyword] === true && (keyword === "$flagged" || !isFlag(keyword)));
