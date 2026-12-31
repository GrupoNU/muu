import { foldForMatch } from "@muu/core/mail/addressIndex";
import type { SearchSnippet } from "@muu/core/mail/snippet";
import type { Email, Mailbox } from "@muu/core/mail/types";

import { questionOf, type Missing, type Question, type Term } from "../store/question";
import { planOf, type SearchView } from "./search";
import { byRole, hiddenMailboxes } from "./view";

/** What was looked through, by an answer that the phone gave without its server. */
export interface OnPhone {
  /** Every message since this second; null: all of them; undefined: nobody knows, because it is still being filled. */
  readonly since: number | null | undefined;
  /** The same for the text of messages. Of the others: who, the subject and the beginning. */
  readonly textSince: number | null | undefined;
  /** Spam was asked for, and its words are not on the phone. */
  readonly leavesSpamOut: boolean;
  /** What was asked and only the server can answer. Then nothing was looked for. */
  readonly cannot: readonly Missing[];
}

/** Its server did not answer, and the phone could not read what it keeps. Without what the library said: it may repeat what was searched for. */
export class PhoneFailed extends Error {
  constructor() {
    super("The phone could not search");
    this.name = "PhoneFailed";
  }
}

/** Of several accounts, what is true of all of them. */
export function together(some: readonly OnPhone[]): OnPhone | undefined {
  const [first, ...others] = some;
  if (first === undefined) return undefined;
  const later = (a: number | null | undefined, b: number | null | undefined): number | null | undefined => (a === undefined || b === undefined ? undefined : a === null ? b : b === null ? a : Math.max(a, b));
  return others.reduce(
    (all, one) => ({
      since: later(all.since, one.since),
      textSince: later(all.textSince, one.textSince),
      leavesSpamOut: all.leavesSpamOut || one.leavesSpamOut,
      cannot: [...new Set([...all.cannot, ...one.cannot])],
    }),
    first,
  );
}

/** The search as the phone can answer it. Undefined: there is nothing to look for. */
export function questionFor(view: SearchView, mailboxes: readonly Mailbox[]): Question | undefined {
  const { filter } = planOf(view, mailboxes);
  return filter == null ? undefined : questionOf(filter, { hidden: [...hiddenMailboxes(view, mailboxes)], junk: byRole(mailboxes, "junk")?.id });
}

/** The server looks for whole words. This finds no message that it would not. */
export const inWholeWords = ({ branches, ...question }: Question): Question => ({
  ...question,
  branches: branches.map((branch) => (branch.words === undefined ? branch : { ...branch, words: { ...branch.words, all: branch.words.all.map(({ text }) => ({ text, isBeginning: false })) } })),
});

const WORD = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;
/** Around the first word that is found in a text. */
const BEFORE = 60;
const AFTER = 200;

/** One word after another, each one folded; only the last may be a beginning. */
interface Wanted {
  readonly words: readonly string[];
  readonly isBeginning: boolean;
}

const wantedOf = ({ text, isBeginning }: Term): Wanted => ({ words: [...text.matchAll(WORD)].map(([word]) => foldForMatch(word)), isBeginning });

/** Marks a message as the server does (@muu/core/mail/snippet), in its subject, and in its text or its preview. */
export function marksIn(question: Question, { id, subject, preview }: Pick<Email, "id" | "subject" | "preview">, text: string | undefined): SearchSnippet {
  const wanted = question.branches.flatMap(({ words }) => words?.all ?? []).map(wantedOf).filter(({ words }) => words.length > 0);
  return { emailId: id, subject: marked(subject ?? "", wanted), preview: around(preview ?? "", wanted) ?? around(text ?? "", wanted) };
}

function around(text: string, wanted: readonly Wanted[]): string | undefined {
  const [first] = placesOf(text, wanted, 1);
  if (first === undefined) return undefined;
  const start = first[0] <= BEFORE ? 0 : text.indexOf(" ", first[0] - BEFORE) + 1;
  return marked(text.slice(Math.min(start, first[0]), first[1] + AFTER), wanted);
}

function marked(text: string, wanted: readonly Wanted[]): string | undefined {
  const places = placesOf(text, wanted, Infinity);
  if (places.length === 0) return undefined;
  let said = "";
  let at = 0;
  for (const [from, to] of places) {
    said += `${escaped(text.slice(at, from))}<mark>${escaped(text.slice(from, to))}</mark>`;
    at = to;
  }
  return said + escaped(text.slice(at));
}

const escaped = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&#34;").replace(/'/g, "&#39;");

/** Where they are, in order, and none over another. */
function placesOf(text: string, wanted: readonly Wanted[], most: number): readonly (readonly [from: number, to: number])[] {
  const words: { readonly word: string; readonly from: number; readonly to: number }[] = [];
  const places: (readonly [number, number])[] = [];
  const longest = Math.max(1, ...wanted.map(({ words: { length } }) => length));
  for (const match of text.matchAll(WORD)) {
    words.push({ word: foldForMatch(match[0]), from: match.index, to: match.index + match[0].length });
    if (words.length > longest) words.shift();
    const end = words.at(-1);
    const found = wanted
      .filter(({ words: some, isBeginning }) => {
        const last = some.length - 1;
        const here = words.slice(-some.length);
        return here.length === some.length && some.every((one, n) => (n === last && isBeginning ? here[n]?.word.startsWith(one) : here[n]?.word === one));
      })
      .map(({ words: some }) => words.at(-some.length)?.from ?? 0);
    if (found.length === 0 || end === undefined) continue;
    const from = Math.min(...found);
    // A row of words may end where another one began.
    while ((places.at(-1)?.[1] ?? -1) > from) places.pop();
    places.push([from, end.to]);
    if (places.length >= most) break;
  }
  return places;
}
