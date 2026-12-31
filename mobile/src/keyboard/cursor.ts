import type { FlashListRef } from "@shopify/flash-list";
import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";

import type { Row } from "../state/rows";

/** The conversation where the keys are, on the list. Nobody sees it until a key moves it. */
interface Place {
  readonly key: string;
  /** Where it was: when it leaves, the one that takes its place is next. */
  readonly at: number;
}

let place: Place | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function setCursor(next: Place | undefined): void {
  place = next;
  for (const listener of listeners) listener();
}

/** Where it is among these, or -1. */
export function cursorAt(rows: readonly Row[]): number {
  if (place === undefined) return -1;
  const { key, at } = place;
  const found = rows.findIndex((row) => row.key === key);
  return found >= 0 ? found : Math.min(at, rows.length - 1);
}

/** The key of the row where it is, and the list, that moves for it to be seen. */
export function useCursorInSight(rows: readonly Row[]): { readonly cursor: string | undefined; readonly place: RefObject<FlashListRef<Row> | null> } {
  const list = useRef<FlashListRef<Row>>(null);
  const isShown = useSyncExternalStore(subscribe, () => place) !== undefined;
  const at = isShown ? cursorAt(rows) : -1;
  const cursor = rows[at]?.key;
  useEffect(() => {
    if (at < 0) return;
    const { startIndex = 0, endIndex = -1 } = list.current?.computeVisibleIndices() ?? {};
    // Only when it is not seen whole.
    if (at <= startIndex || at >= endIndex) void list.current?.scrollToIndex({ index: at, viewPosition: at <= startIndex ? 0 : 1 });
  }, [at, cursor]);
  return { cursor, place: list };
}

export function moveCursor(rows: readonly Row[], by: number): number {
  const before = cursorAt(rows);
  const at = before < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, before + by));
  const row = rows[at];
  if (row === undefined) return -1;
  setCursor({ key: row.key, at });
  return at;
}
