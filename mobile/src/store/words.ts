import type { Command, Value } from "./db";

/**
 * What can be searched (docs/specs/L2-mobile-store.md §4.2): the subject, the people and the
 * text of each message, or its preview while its text is not here. The table keeps no text, so
 * its rows are always made from the others, here and nowhere else.
 *
 * Nothing of Spam is in it. What goes into it is what people receive, so a word that nobody has
 * any more has to leave the file too. Taking a row out only marks it: {@link LEFT} remembers
 * that there is something to go, and {@link FORGET} takes it, a little each time.
 */

/** In some folder, and in none that is Spam. */
export const IN_PLACE = (pk: string): string =>
  `EXISTS (SELECT 1 FROM place p WHERE p.pk = ${pk})
   AND NOT EXISTS (SELECT 1 FROM place j JOIN mailbox s ON s.n = j.mailbox WHERE j.pk = ${pk} AND s.role = 'junk')`;

const LISTED = "(SELECT value FROM json_each(?))";
const HAS_WORDS = (pk: string): string => `EXISTS (SELECT 1 FROM words_docsize d WHERE d.id = ${pk})`;

/** The first of who wrote has its columns; the others, and who it was for, are in `rest`. */
const PEOPLE = `concat_ws(' ', m.from_name, m.from_email, (
  SELECT group_concat(concat_ws(' ', who.value->>'name', who.value->>'email'), ' ')
  FROM json_each(json_array(m.rest->'$.from', m.rest->'$.to', m.rest->'$.cc')) list, json_each(list.value) who))`;

const MISSING = `INSERT INTO words (rowid, subject, people, content)
  SELECT m.pk, coalesce(m.subject, ''), ${PEOPLE}, coalesce((SELECT b.text FROM body b WHERE b.blob = m.blob AND b.text <> ''), m.preview, '')
  FROM message m WHERE m.pk IN ${LISTED} AND ${IN_PLACE("m.pk")} AND NOT ${HAS_WORDS("m.pk")} ORDER BY m.pk`;

const LEFT = "wordsLeft";
/** Some of it was erased for good. */
const ERASED = "wordsErased";
/** When it was first seen that there was something, in seconds. */
const SINCE = "wordsSince";
const SETTLED = "wordsSettled";
const MARK = `INSERT INTO meta (key, value) SELECT '${LEFT}', '1' WHERE`;
const AGAIN = "ON CONFLICT (key) DO UPDATE SET value = value + 1";

/**
 * After the messages and their places are written. `rewritten`: they may say something else, or
 * be another message, or none. `moved`: only where they are.
 */
export function wordsOfMessages(rewritten: readonly number[], moved: readonly number[], erased: readonly number[] = []): readonly Command[] {
  const [all, some] = [JSON.stringify([...rewritten, ...moved]), JSON.stringify(moved)];
  return [
    [`${MARK} EXISTS (SELECT 1 FROM json_each(?) v WHERE ${HAS_WORDS("v.value")} AND NOT (${IN_PLACE("v.value")})) ${AGAIN}`, [all]],
    // Before their rows go. In Spam they had none any more, and what they left is in the file.
    [`INSERT INTO meta (key, value) SELECT '${ERASED}', '1' WHERE EXISTS (SELECT 1 FROM json_each(?)) AND EXISTS (SELECT 1 FROM meta WHERE key = '${LEFT}') ${AGAIN}`, [JSON.stringify(erased)]],
    [`DELETE FROM words WHERE rowid IN ${LISTED}`, [JSON.stringify(rewritten)]],
    [`DELETE FROM words WHERE rowid IN (SELECT v.value FROM json_each(?) v WHERE NOT (${IN_PLACE("v.value")}))`, [some]],
    [MISSING, [all]],
  ];
}

/** Around a change of the texts with these bytes: `change` goes in the middle. */
export function wordsOfTexts(blobs: string, change: readonly Command[]): readonly Command[] {
  const pks = `(SELECT pk FROM message WHERE blob <> '' AND blob IN ${LISTED})`;
  return [
    [`${MARK} EXISTS (SELECT 1 FROM body b JOIN message m ON m.blob = b.blob WHERE b.blob IN ${LISTED} AND b.text <> '' AND ${HAS_WORDS("m.pk")}) ${AGAIN}`, [blobs]],
    ...change,
    [`DELETE FROM words WHERE rowid IN ${pks}`, [blobs]],
    [MISSING.replace(LISTED, pks), [blobs]],
  ];
}

/**
 * The messages of folders that became Spam, stopped being it or went away. They may be very
 * many, so they are noted with the folders, and followed some at a time ({@link FOLLOWED}).
 */
const BEHIND = "wordsBehind/";
const IS_BEHIND = `key >= '${BEHIND}' AND key < 'wordsBehind0'`;
const AT_ONCE = 200;

export const behind = (pks: readonly number[], from: number): readonly Command[] =>
  Array.from({ length: Math.ceil(pks.length / AT_ONCE) }, (_, n): Command => ["INSERT INTO meta (key, value) VALUES (?, ?)", [`${BEHIND}${from + n}`, JSON.stringify(pks.slice(n * AT_ONCE, (n + 1) * AT_ONCE))]]);
export const LAST_BEHIND = `SELECT coalesce(max(CAST(substr(key, ${BEHIND.length + 1}) AS INTEGER)), 0) AS last FROM meta WHERE ${IS_BEHIND}`;
export const NEXT_BEHIND = `SELECT key, value FROM meta WHERE ${IS_BEHIND} LIMIT 1`;
export const followed = (key: string): Command => ["DELETE FROM meta WHERE key = ?", [key]];

/** Some pages of the index are written again without what is not there any more. It goes on where it was. */
export const FORGET: Command = ["INSERT INTO words (words, rank) VALUES ('merge', -64)"];

/** The least between two times: with a large mailbox, it writes the whole index. */
export const FORGET_EVERY = 6 * 3_600;
/** What was erased for good waits less: whoever empties Trash one by one does not write the index each time. */
export const FORGET_ERASED_EVERY = 3_600;
/** The most that it waits for a moment when nothing else is done, from when the app first saw it. */
export const FORGET_BY = 24 * 3_600;

export const WHAT_IS_LEFT = `SELECT (SELECT value FROM meta WHERE key = '${LEFT}') AS "left", (SELECT value FROM meta WHERE key = '${SETTLED}') AS settled,
  (SELECT value FROM meta WHERE key = '${ERASED}') AS erased, (SELECT value FROM meta WHERE key = '${SINCE}') AS since`;

const KEEP = "ON CONFLICT (key) DO UPDATE SET value = excluded.value";
export const seenSince = (now: number): Command => [`INSERT INTO meta (key, value) VALUES ('${SINCE}', ?) ${KEEP}`, [String(now)]];


/** Only what there was when it began: what left meanwhile waits for the next time. */
export const forgotten = ({ left, erased }: { readonly left: Value; readonly erased: Value }, now: number): readonly Command[] => [
  [`DELETE FROM meta WHERE key = '${LEFT}' AND value = ?`, [left]],
  [`DELETE FROM meta WHERE key = '${ERASED}' AND value = ?`, [erased]],
  [`DELETE FROM meta WHERE key = '${SINCE}'`],
  [`INSERT INTO meta (key, value) VALUES ('${SETTLED}', ?) ${KEEP}`, [String(now)]],
];
