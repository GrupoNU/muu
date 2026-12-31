import { hasKeyword } from "@muu/core/mail/labels";
import type { Email } from "@muu/core/mail/types";

import type { Value } from "./db";
import { HAS_ATTACHMENT, isFlag, KEYWORD_FLAGS } from "./mailFlags";

/**
 * A search, as the copy answers it (docs/specs/L2-mobile-store.md §12.1).
 *
 * It begins from the filter that the server would get, and not from what was typed: there is
 * one grammar, and this only answers it. Each branch of an OR is a walk of its own, down the
 * dates, by the shortest way there is: its words, its label, or whatever it asks for.
 *
 * What a person typed is a value in every statement. The words are also written in the language
 * of FTS5, where each one goes between quotes and so is only letters: see {@link matching}.
 */

/** A word, or several in a row. */
export interface Term {
  readonly text: string;
  /** It may be the beginning of a word. Between quotes it is not. */
  readonly isBeginning: boolean;
}

export interface Words {
  readonly all: readonly Term[];
  readonly none: readonly Term[];
}

interface Condition {
  /** About the number of a message, that takes the place of `{pk}`. */
  readonly sql: string;
  readonly params: readonly Value[];
  readonly test: (email: Email) => boolean;
}

export interface Branch {
  readonly words: Words | undefined;
  /** Received at this second or later, and before the other. */
  readonly from: number;
  readonly until: number;
  /** Messages in order, from the newest: `d.pk` of these. */
  readonly source: Pick<Condition, "sql" | "params">;
  readonly conditions: readonly Condition[];
}

export interface Question {
  readonly branches: readonly Branch[];
  /** What it asks and the phone does not have. With any, there are no branches. */
  readonly cannot: readonly Missing[];
  /** It asks for Spam too, that has no words here. */
  readonly leavesSpamOut: boolean;
}

export type Missing = "cc" | "bcc" | "spam" | "other";

type Filter = Readonly<Record<string, unknown>>;

const UNREAD = `flags & ${KEYWORD_FLAGS.$seen} = 0`;
const WITH_FILES = `flags & ${HAS_ATTACHMENT} <> 0`;
/** So that "unread" and "with a file" do not look at every message there is. */
export const QUESTION_INDEXES = [`CREATE INDEX message_unread ON message (pk) WHERE ${UNREAD}`, `CREATE INDEX message_files ON message (pk) WHERE ${WITH_FILES}`] as const;

const EVERYTHING = "FROM message d WHERE true";
const FOLDER = "(SELECT n FROM mailbox WHERE id = ?)";
const LAST = 2 ** 33;

const is = (email: Email, keyword: string): boolean => hasKeyword(email.keywords, keyword);
const isIn = ({ mailboxIds = {} }: Email, id: string): boolean => mailboxIds[id] === true;

export function questionOf(filter: Filter, { hidden, junk }: { readonly hidden: readonly string[]; readonly junk: string | undefined }): Question {
  const nodes = filter.operator === "OR" ? (filter.conditions as readonly Filter[]) : [filter];
  const cannot = new Set<Missing>();
  let leavesSpamOut = false;
  const branches = nodes.map((node) => {
    const { branch, isInSpam } = branchOf(node.operator === "AND" ? (node.conditions as readonly Filter[]) : [node], hidden, junk, cannot);
    if (branch.words !== undefined && isInSpam === "only") cannot.add("spam");
    leavesSpamOut ||= branch.words !== undefined && isInSpam === "too";
    return branch;
  });
  return cannot.size > 0 ? { branches: [], cannot: [...cannot], leavesSpamOut: false } : { branches, cannot: [], leavesSpamOut };
}

function branchOf(filters: readonly Filter[], hidden: readonly string[], junk: string | undefined, cannot: Set<Missing>): { readonly branch: Branch; readonly isInSpam: "no" | "too" | "only" } {
  const texts: string[] = [];
  const conditions: Condition[] = [];
  // By how few there usually are.
  const sources: { rank: number; sql: string; params: readonly Value[] }[] = [];
  let [from, until] = [0, LAST];
  let folder: string | undefined;
  let isEverywhere = false;

  const set = (rows: string, params: readonly Value[], isWanted: boolean, test: (email: Email) => boolean, rank?: number): void => {
    if (isWanted && rank !== undefined) sources.push({ rank, sql: `FROM ${rows}`, params });
    conditions.push({ sql: `{pk} ${isWanted ? "" : "NOT "}IN (SELECT d.pk FROM ${rows})`, params, test: (email) => test(email) === isWanted });
  };
  const keyword = (name: string, isWanted: boolean): void => {
    const test = (email: Email): boolean => is(email, name);
    if (name === "$seen") set(`message d INDEXED BY message_unread WHERE d.${UNREAD}`, [], !isWanted, (email) => !test(email), 2);
    else if (isFlag(name) && name !== "$flagged") set(`message d WHERE d.flags & ${KEYWORD_FLAGS[name]} <> 0`, [], isWanted, test);
    else set("label d WHERE d.keyword = ?", [name], isWanted, test, 1);
  };

  for (const filter of filters)
    for (const [name, value] of Object.entries(filter)) {
      if (name === "text" && typeof value === "string") texts.push(value);
      else if (name === "after" && typeof value === "string") from = Math.max(from, secondAfter(value));
      else if (name === "before" && typeof value === "string") until = Math.min(until, secondAfter(value));
      else if (name === "hasAttachment" && typeof value === "boolean") set(`message d INDEXED BY message_files WHERE d.${WITH_FILES}`, [], value, ({ hasAttachment }) => hasAttachment === true, 3);
      else if (name === "hasKeyword" && typeof value === "string") keyword(value, true);
      else if (name === "notKeyword" && typeof value === "string") keyword(value, false);
      else if ((name === "minSize" || name === "maxSize") && typeof value === "number") {
        const isLeast = name === "minSize";
        conditions.push({
          sql: `(SELECT coalesce(m.rest->>'$.size', 0) FROM message m WHERE m.pk = {pk}) ${isLeast ? ">=" : "<"} ?`,
          params: [value],
          test: ({ size = 0 }) => (isLeast ? size >= value : size < value),
        });
      } else if (name === "inMailbox" && typeof value === "string") {
        folder = value;
        set(`place d WHERE d.mailbox = ${FOLDER}`, [value], true, (email) => isIn(email, value), 4);
      } else if (name === "inMailboxOtherThan" && Array.isArray(value) && value.length === 0) isEverywhere = true;
      else cannot.add(name === "cc" || name === "bcc" ? name : "other");
    }

  if (folder === undefined) {
    // Those of Spam leave the index a moment after a folder becomes that. None is found meanwhile.
    const apart = !isEverywhere ? hidden : texts.length > 0 && junk !== undefined ? [junk] : [];
    conditions.push({
      sql: "EXISTS (SELECT 1 FROM place v WHERE v.pk = {pk})",
      params: [],
      test: ({ mailboxIds = {} }) => Object.values(mailboxIds).includes(true),
    });
    if (apart.length > 0) set("place d WHERE d.mailbox IN (SELECT n FROM mailbox WHERE id IN (SELECT value FROM json_each(?)))", [JSON.stringify(apart)], false, (email) => apart.some((id) => isIn(email, id)));
  }
  const [source] = sources.sort((a, b) => a.rank - b.rank);
  return {
    branch: { words: texts.length === 0 ? undefined : wordsIn(texts.join(" ")), from, until, source: source ?? { sql: EVERYTHING, params: [] }, conditions },
    isInSpam: folder !== undefined ? (folder === junk ? "only" : "no") : isEverywhere && junk !== undefined ? "too" : "no",
  };
}

/** The first whole second that is not before this. */
function secondAfter(date: string): number {
  const time = Date.parse(date);
  return Number.isNaN(time) ? 0 : Math.min(Math.max(Math.ceil(time / 1000), 0), LAST);
}

/** What `unicode61` takes for a part of a word. Anything else only separates them. */
const LETTER = /[\p{L}\p{N}\p{Co}]/u;

/** Most messages have a word that begins with any letter: alone, it is a word. In Chinese or Japanese it says something. */
const ONE_LETTER = /^[\0-\u024f]$/;

/** As the server reads them: all of these words, those between quotes in a row, and not the ones after a dash. */
export function wordsIn(text: string): Words {
  const all: Term[] = [];
  const none: Term[] = [];
  for (const [, dash = "", quoted, word] of text.matchAll(/(?<!\S)(-?)(?:"([^"]*)"?|(\S+))/gu)) {
    const said = quoted ?? word ?? "";
    if (!LETTER.test(said)) continue;
    if (dash === "") all.push({ text: said, isBeginning: quoted === undefined && !ONE_LETTER.test(said) });
    else none.push({ text: said, isBeginning: false });
  }
  return { all, none };
}

/** In the language of FTS5. Between quotes, that are doubled inside, nothing means anything but its letters. */
const matching = (terms: readonly Term[], how: "AND" | "OR"): string =>
  terms.map(({ text, isBeginning }) => `"${text.replace(/\0/g, " ").replace(/"/g, '""')}"${isBeginning ? " *" : ""}`).join(` ${how} `);

/**
 * The messages of a branch, from the newest, under a number. `among`: only these, from any
 * place, to know which of them it finds. Then the words are gone through once, between the
 * first and the last of these: to ask for each one, FTS5 would look every word up again.
 */
export function walkOfBranch({ words, from, until, source, conditions }: Branch, below: number, count: number, among?: readonly number[]): readonly [sql: string, params: readonly Value[]] | undefined {
  const range = [Math.max(from * 2 ** 20, Math.min(...(among ?? [0]))), Math.min(until * 2 ** 20, below, Math.max(...(among ?? [Number.MAX_SAFE_INTEGER - 1])) + 1)] as const;
  const list = among === undefined ? undefined : JSON.stringify(among);
  // Only signs were looked for. There is no word like that.
  if (words?.all.length === 0 && words.none.length === 0) return undefined;
  const isByWords = words !== undefined && words.all.length > 0;
  const tests = conditions.map(({ sql, params }) => ({ sql: sql.replace("{pk}", isByWords ? "+words.rowid" : "+d.pk"), params }));
  if (isByWords) {
    const { all, none } = words;
    const match = none.length === 0 ? matching(all, "AND") : `(${matching(all, "AND")}) NOT (${matching(none, "OR")})`;
    return [
      `SELECT words.rowid AS pk FROM words WHERE words MATCH ? AND words.rowid >= ? AND words.rowid < ?${list === undefined ? "" : " AND +words.rowid IN (SELECT value FROM json_each(?))"}
       ${tests.map(({ sql }) => `AND ${sql}`).join("\n")} ORDER BY words.rowid DESC LIMIT ?`,
      [match, ...range, ...(list === undefined ? [] : [list]), ...tests.flatMap(({ params }) => params), count],
    ];
  }
  const rows = list === undefined ? source : { sql: "FROM message d WHERE d.pk IN (SELECT value FROM json_each(?))", params: [list] };
  return [
    `SELECT d.pk ${rows.sql} AND d.pk >= ? AND d.pk < ?${words === undefined ? "" : " AND +d.pk NOT IN (SELECT rowid FROM words WHERE words MATCH ?)"}
     ${tests.map(({ sql }) => `AND ${sql}`).join("\n")} ORDER BY d.pk DESC LIMIT ?`,
    [...rows.params, ...range, ...(words === undefined ? [] : [matching(words.none, "OR")]), ...tests.flatMap(({ params }) => params), count],
  ];
}

/** The same, of a message that is not as the copy has it. `hasWords`: whether its words are those. */
export const isInBranch = ({ words, from, until, conditions }: Branch, email: Email, second: number, hasWords: boolean): boolean =>
  (words === undefined || hasWords) && second >= from && second < until && conditions.every(({ test }) => test(email));

/** Only the words of a branch, to know which messages have them wherever they are. */
export const wordsOnly = ({ words }: Branch): Branch => ({ words, from: 0, until: LAST, source: { sql: EVERYTHING, params: [] }, conditions: [] });
