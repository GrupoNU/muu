import { planFilter, type FilterPlan } from "@muu/core/mail/searchFilter";
import { firstGroup, isEmptyGroup, parseSearchQuery } from "@muu/core/mail/searchQuery";
import type { Mailbox } from "@muu/core/mail/types";

/** One search. The same words asked for again are another one. */
export interface SearchView {
  readonly kind: "search";
  /** All of it, with its operators, as it is in the box. */
  readonly text: string;
  /** When it was asked for: "the last 7 days" means the same on every page. */
  readonly at: number;
  /** In every account, and not only in the one on screen. */
  readonly everyAccount: boolean;
}

export interface SearchPlan extends FilterPlan {
  /**
   * It has filters and no words, and no server answers that for a whole account:
   * this is about the Inbox only.
   */
  readonly inboxOnly: boolean;
  /** Words are looked for, so there is something to mark. */
  readonly hasWords: boolean;
}

/** What to ask an account for, what it cannot answer, and why. */
export function planSearch({ text, at }: Pick<SearchView, "text" | "at">, mailboxes: readonly Mailbox[]): SearchPlan {
  const query = parseSearchQuery(text, new Date(at));
  const plan = planFilter(query, mailboxes);
  const hasWords = query.groups.some(({ text: words, fields }) => words !== "" || Object.keys(fields).length > 0);
  if (plan.problems.length === 1 && plan.problems[0]?.code === "needsTextOrFolder") {
    const groups = query.groups.map((group) => (isEmptyGroup(group) ? group : { ...group, inMailbox: "inbox" }));
    const inbox = planFilter({ ...query, groups }, mailboxes);
    if (inbox.filter !== undefined) return { ...inbox, inboxOnly: true, hasWords };
  }
  return { ...plan, inboxOnly: false, hasWords };
}

const known = new WeakMap<SearchView, WeakMap<readonly Mailbox[], SearchPlan>>();

/** {@link planSearch}, once for each search: every row of the list asks. */
export function planOf(view: SearchView, mailboxes: readonly Mailbox[]): SearchPlan {
  const plans = known.get(view) ?? new WeakMap<readonly Mailbox[], SearchPlan>();
  known.set(view, plans);
  const plan = plans.get(mailboxes) ?? planSearch(view, mailboxes);
  plans.set(mailboxes, plan);
  return plan;
}

/** Whether there is anything to search for. An operator without its value is not. */
export function canSearch(text: string): boolean {
  const { groups, unsupported } = parseSearchQuery(text);
  return groups.some((group) => !isEmptyGroup(group)) || unsupported.some(({ reason }) => reason !== "incomplete");
}

/** Whether Spam and Trash can be let into this search. */
export function canIncludeEverything(text: string): boolean {
  if (firstGroup(text).inMailbox !== undefined || parseSearchQuery(text).groups.length !== 1) return false;
  const plan = planSearch({ text: `${text} in:anywhere`, at: Date.now() }, []);
  return plan.filter !== undefined && !plan.inboxOnly;
}
