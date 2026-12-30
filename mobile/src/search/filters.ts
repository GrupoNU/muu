import { firstGroup, parseSearchQuery, withGroupPatch, type GroupPatch } from "@muu/core/mail/searchQuery";

/**
 * The filters under the box. Each one writes an operator in its text and reads
 * itself from there: the text is all there is.
 */
export type FilterId = "from" | "to" | "label" | "attachment" | "date" | "unread" | "anywhere";

/** What a tap does to a filter that is off. */
export type Tap =
  /** Writes the operator, and its values are suggested. */
  | { readonly kind: "write"; readonly text: string }
  | { readonly kind: "ask" }
  | { readonly kind: "run"; readonly text: string };

export interface Filter {
  readonly id: FilterId;
  /** What it is set to, or undefined when it is off. */
  readonly value: FilterValue | undefined;
  /** The text without it. */
  readonly without: string;
  readonly tap: Tap;
}

export type FilterValue =
  | { readonly kind: "on" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "days"; readonly days: number }
  /** The first day that is in, and the first one that is not. */
  | { readonly kind: "dates"; readonly after: string | undefined; readonly before: string | undefined };

export const DAY_CHOICES = [7, 30, 90, 365] as const;
const DAY_MS = 86_400_000;

/** The filters of this text: those that are on come first. None beside an OR, where nobody could tell what they are about. */
export function filtersOf(text: string, hasLabels: boolean, now = new Date()): readonly Filter[] {
  const { groups } = parseSearchQuery(text, now);
  if (groups.length > 1) return [];
  const { fields, label, hasAttachment, unread, after, before, inMailbox } = firstGroup(text, now);
  const set = (patch: GroupPatch): string => patched(text, patch, now);
  const without = (field: "from" | "to"): string => set({ fields: Object.fromEntries(Object.entries(fields).filter(([name]) => name !== field)) });
  const written = (operator: string): Tap => ({ kind: "write", text: `${text.trim()} ${operator}`.trim() });
  const words = (value: string | undefined): FilterValue | undefined => (value === undefined ? undefined : { kind: "text", text: value });
  const all: readonly Filter[] = [
    { id: "from", value: words(fields.from), without: without("from"), tap: written("from:") },
    { id: "to", value: words(fields.to), without: without("to"), tap: written("to:") },
    ...(hasLabels || label !== undefined ? [{ id: "label", value: words(label), without: set({ label: undefined }), tap: written("label:") } as const] : []),
    { id: "attachment", value: hasAttachment === true ? { kind: "on" } : undefined, without: set({ hasAttachment: undefined }), tap: { kind: "run", text: set({ hasAttachment: true }) } },
    { id: "date", value: dates(after, before, now), without: set({ after: undefined, before: undefined }), tap: { kind: "ask" } },
    { id: "unread", value: unread === true ? { kind: "on" } : undefined, without: set({ unread: undefined }), tap: { kind: "run", text: set({ unread: true }) } },
    // Off, it is offered under the results.
    ...(inMailbox === "anywhere" ? [{ id: "anywhere", value: { kind: "on" }, without: set({ inMailbox: undefined }), tap: { kind: "ask" } } as const] : []),
  ];
  return [...all.filter(({ value }) => value !== undefined), ...all.filter(({ value }) => value === undefined)];
}

/** From that many days ago on. */
export function withDays(text: string, days: number, now = new Date()): string {
  return patched(text, { after: new Date(now.getTime() - days * DAY_MS).toISOString(), before: undefined }, now);
}

export const withEverything = (text: string): string => patched(text, { inMailbox: "anywhere" });

/** What could not be used stays written, and goes on being named under the box. */
function patched(text: string, patch: GroupPatch, now = new Date()): string {
  const left = parseSearchQuery(text, now).unsupported.filter(({ reason }) => reason !== "incomplete");
  return [withGroupPatch(text, patch, now), ...left.map(({ raw }) => raw)].filter((part) => part !== "").join(" ");
}

function dates(after: string | undefined, before: string | undefined, now: Date): FilterValue | undefined {
  if (after === undefined && before === undefined) return undefined;
  const days = after === undefined || before !== undefined ? undefined : (now.getTime() - Date.parse(after)) / DAY_MS;
  // A date in the text is the start of its day.
  const choice = DAY_CHOICES.find((one) => days !== undefined && days >= one && days < one + 1.01);
  return choice === undefined ? { kind: "dates", after, before } : { kind: "days", days: choice };
}
