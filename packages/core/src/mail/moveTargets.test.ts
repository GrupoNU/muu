import { expect, it } from "vitest";

import { moveTargets } from "./moveTargets";
import type { Mailbox, MailboxRole } from "./types";

const box = (id: string, role: MailboxRole | null = null, extra: Partial<Mailbox> = {}): Mailbox =>
  ({ id, name: id, role, parentId: null, sortOrder: 0, unreadEmails: 0, myRights: { mayAddItems: true }, ...extra }) as unknown as Mailbox;

const BOXES = [
  box("INBOX", "inbox"), box("Archive", "archive"), box("Sent", "sent"), box("Drafts", "drafts"), box("Junk", "junk"), box("Trash", "trash"),
  box("Works"), box("Works/2026", null, { parentId: "Works" }), box("Snoozed"), box("Calendar"),
  box("Shared", null, { myRights: { mayAddItems: false } as Mailbox["myRights"] }),
];
const ids = (options: Parameters<typeof moveTargets>[1]): readonly string[] => moveTargets(BOXES, options).map(({ mailbox }) => mailbox.id);

it("offers every folder where a conversation can be put, and not the one it is in", () => {
  expect(new Set(ids({ shown: "INBOX", snoozedName: "Snoozed" }))).toEqual(new Set(["Archive", "Junk", "Trash", "Works", "Works/2026"]));
  expect(ids({ shown: "Works", snoozedName: "Snoozed" })).toContain("INBOX");
});

it("says how deep each one is", () => {
  expect(moveTargets(BOXES, {}).find(({ mailbox }) => mailbox.id === "Works/2026")?.depth).toBe(1);
});

it("does what the person chose about what is hidden", () => {
  expect(ids({ visibility: { Calendar: "show", Works: "hide" } })).toContain("Calendar");
  expect(ids({ visibility: { Calendar: "show", Works: "hide" } })).not.toContain("Works");
});
