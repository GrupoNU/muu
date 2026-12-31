import { useRouter } from "expo-router";
import { useMemo } from "react";

import { useMailStore } from "../mail/MailProvider";
import type { Triage } from "../mail/useTriage";
import { verbsFor, type RowVerb } from "../mail/verbs";
import { snoozedFolder, type MailStore } from "../state/mailStore";
import { isRowStarred, isRowUnread, type Row } from "../state/rows";
import type { View } from "../state/view";
import { cursorAt, moveCursor, setCursor } from "./cursor";
import type { Doing } from "./keys";
import { useKeys } from "./useKeys";

/** The verbs of the table, for these conversations. What cannot be done to them is not done. */
export function verbKeys(store: MailStore, triage: Triage, rowsOf: () => readonly Row[], onLeave?: () => void): Doing {
  const first = (...wanted: readonly RowVerb[]) => (): void => {
    const rows = rowsOf();
    const verb = verbsFor(store, rows).find((one) => wanted.includes(one));
    if (verb !== undefined) triage.run(verb, rows, onLeave);
  };
  return {
    archive: first("archive"),
    delete: first("delete"),
    toggleSpam: first("spam", "notSpam"),
    toggleFlag: first("star", "unstar"),
    toggleMute: first("mute", "unmute"),
    snooze: first("snooze"),
    labelAs: first("labels"),
    markRead: ({ read }) => {
      const rows = rowsOf().filter((row) => isRowUnread(row) === read);
      if (rows.length > 0) triage.run(read ? "markRead" : "markUnread", rows, read ? undefined : onLeave);
    },
    moreActions: () => {
      const rows = rowsOf();
      if (rows.length > 0) triage.more(rows, onLeave === undefined ? {} : { onLeave });
    },
    undo: () => void store.undo(),
  };
}

/** Where the keys go from any screen with mail. */
export function useGoing(): Doing {
  const router = useRouter();
  const store = useMailStore();
  return useMemo(() => {
    const show = (view: View | undefined): void => {
      if (view === undefined) return;
      setCursor(undefined);
      if (router.canDismiss()) router.dismissAll();
      void store.show(view);
    };
    const folder = (id: string | undefined): View | undefined => (id === undefined ? undefined : { kind: "mailbox", mailboxId: id });
    return {
      compose: () => { router.push("/compose"); },
      focusSearch: () => { router.push("/search"); },
      help: () => { router.push("/settings/keyboard"); },
      goToMailbox: ({ role }) => {
        const { active } = store.getState();
        if (role === "inbox") show({ kind: "inbox" });
        else if (active !== undefined) show(folder(store.mailboxes(active).find((one) => one.role === role)?.id));
      },
      goToSnoozed: () => {
        const { active, mail } = store.getState();
        const here = active === undefined ? undefined : mail[active];
        show(folder(here === undefined ? undefined : snoozedFolder(here)?.id));
      },
    };
  }, [router, store]);
}

/** The keys of a list of conversations: the ones selected, or the one where the keys are. */
export function useListKeys(triage: Triage, onOpen: (row: Row) => void, isOn = true): void {
  const store = useMailStore();
  const going = useGoing();
  const rows = (): readonly Row[] => store.getState().list.rows;
  const current = (): Row | undefined => rows()[cursorAt(rows())];
  const chosen = (): readonly Row[] => {
    const selected = store.selectedRows();
    const row = current();
    return selected.length > 0 ? selected : row === undefined ? [] : [row];
  };
  const move = (by: number): void => {
    const at = moveCursor(rows(), by);
    if (at >= rows().length - 3 && store.getState().list.more) void store.loadMore();
  };
  const verbs = verbKeys(store, triage, chosen);
  useKeys(
    isOn
      ? {
          ...going,
          ...verbs,
          next: () => { move(1); },
          previous: () => { move(-1); },
          open: () => {
            const row = current();
            if (row !== undefined) onOpen(row);
          },
          back: () => { store.clearSelection(); },
          selectRow: () => {
            const row = current();
            if (row !== undefined) store.toggleSelected(row.key);
          },
          selectBy: ({ scope }) => {
            const { selection } = store.getState();
            for (const row of rows()) {
              const isWanted = scope === "all" || (scope === "read" && !isRowUnread(row)) || (scope === "unread" && isRowUnread(row)) || (scope === "starred" && isRowStarred(row)) || (scope === "unstarred" && !isRowStarred(row));
              if (selection.has(row.key) !== isWanted) store.toggleSelected(row.key);
            }
          },
          markUnreadFromHere: () => {
            const at = cursorAt(rows());
            if (at >= 0) triage.run("markUnread", rows().slice(at));
          },
          archiveAndAdvance: ({ direction }) => {
            // The next one takes its place by itself.
            verbs.archive?.({ kind: "archive" });
            if (direction === "previous") move(-1);
          },
        }
      : going,
  );
}
