import { requireOptionalNativeModule, type EventSubscription } from "expo";

/** A key of an external keyboard, as `KeyboardEvent` names it, so that the table of the web reads it. */
export interface PressedKey {
  readonly key: string;
  /** Where the key is, whatever its keyboard writes with it. */
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  /** It is still down since the last time. */
  readonly repeat: boolean;
}

/**
 * What android/ next to this file implements. There is no iOS half yet, and there
 * a keyboard only writes.
 *
 * A key comes only when nobody on the screen wanted it: not while somebody writes, but
 * for a few with Ctrl that mean the same in every mail program, and not under a dialog.
 */
export interface MuuKeysModule {
  addListener(event: "onKey", listener: (key: PressedKey) => void): EventSubscription;
}

export const nativeKeys = requireOptionalNativeModule<MuuKeysModule>("MuuKeys") ?? undefined;
