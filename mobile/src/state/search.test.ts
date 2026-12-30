import type { Mailbox } from "@muu/core/mail/types";

import { canIncludeEverything, canSearch, planSearch } from "./search";

const box = (id: string, role: string | null): Mailbox => ({ id, name: id, role }) as unknown as Mailbox;
const BOXES = [box("i", "inbox"), box("t", "trash"), box("j", "junk"), box("Obras", null)];
const AT = Date.UTC(2026, 11, 30, 12);
const plan = (text: string, filtersAlone = false) => planSearch({ text, at: AT, filtersAlone }, BOXES);
const everything = (text: string) => canIncludeEverything({ text, filtersAlone: false });

describe("what a search asks for", () => {
  it("is what the webmail asks for", () => {
    expect(plan("escalera").filter).toEqual({ text: "escalera" });
    expect(plan('from:ana is:unread has:attachment "casa rivas"').filter).toEqual({
      operator: "AND",
      conditions: [{ text: 'ana "casa rivas"' }, { hasAttachment: true }, { notKeyword: "$seen" }],
    });
    expect(plan("in:anywhere casa").filter).toEqual({ operator: "AND", conditions: [{ text: "casa" }, { inMailboxOtherThan: [] }] });
    expect(plan("casa newer_than:7d").filter).toEqual({ operator: "AND", conditions: [{ text: "casa" }, { after: new Date(AT - 7 * 86_400_000).toISOString() }] });
  });

  it("is about everything when there are only filters", () => {
    expect(plan("is:unread has:attachment", true)).toMatchObject({ inboxOnly: false, problems: [], filter: { operator: "AND", conditions: [{ hasAttachment: true }, { notKeyword: "$seen" }] } });
    expect(plan("newer_than:7d", true).inboxOnly).toBe(false);
    // Nothing says how few these are.
    expect(plan("larger:5M", true).inboxOnly).toBe(true);
    expect(canIncludeEverything({ text: "is:unread", filtersAlone: true })).toBe(true);
  });

  it("is about the Inbox on a server from before that, and says so", () => {
    const filters = plan("is:unread has:attachment");
    expect(filters.filter).toEqual({ operator: "AND", conditions: [{ hasAttachment: true }, { notKeyword: "$seen" }, { inMailbox: "i" }] });
    expect(filters).toMatchObject({ inboxOnly: true, scopedMailboxId: "i", hasWords: false, problems: [] });
    expect(plan("casa is:unread")).toMatchObject({ inboxOnly: false, hasWords: true });
    expect(plan("label:Obras")).toMatchObject({ inboxOnly: false, filter: { hasKeyword: "$label:obras" } });
    expect(plan("in:obras is:unread")).toMatchObject({ inboxOnly: false, scopedMailboxId: "Obras" });
  });

  it("names what cannot be answered", () => {
    expect(plan("in:nada casa")).toMatchObject({ filter: undefined, problems: [{ code: "unknownMailbox", detail: "nada" }] });
    expect(plan("-from:ana casa").unsupported).toMatchObject([{ operator: "-from" }]);
  });
});

it("needs something to search for", () => {
  expect(["", "  ", "from:", "is:"].map(canSearch)).toEqual([false, false, false, false]);
  expect(["a", "from:ana", "is:unread", "filename:pdf"].map(canSearch)).toEqual([true, true, true, true]);
});

it("offers Spam and Trash where they can be searched", () => {
  expect(["casa", "from:ana is:unread"].map(everything)).toEqual([true, true]);
  expect(["is:unread", "in:inbox casa", "casa in:anywhere", "a OR b", "label:Obras"].map(everything)).toEqual([false, false, false, false, false]);
});
