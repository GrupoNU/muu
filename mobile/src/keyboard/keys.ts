import { CHORD_TIMEOUT_MS, INITIAL_KEYBOARD_STATE, resolveShortcut, type KeyboardState, type ShortcutAction } from "@muu/core/keyboard/shortcuts";

import type { PressedKey } from "../../modules/muu-keys";

/** What a screen does with the keys that it knows. The others do nothing there. */
export type Doing = { readonly [K in ShortcutAction["kind"]]?: (action: Extract<ShortcutAction, { readonly kind: K }>) => void };
/** The keys that work while somebody writes: they are of the composer, on the web too, and not of the table. */
export type WritingKey = "send" | "cc" | "bcc";

export interface Listener {
  readonly doing: Doing;
  readonly writing?: Readonly<Record<WritingKey, () => void>> | undefined;
  /** Off, only what leaves a corner answers (`keyboardShortcuts` of the account). */
  readonly enabled: boolean;
}

const WRITING: Readonly<Record<string, WritingKey>> = { Enter: "send", KeyC: "cc", KeyB: "bcc" };
/** Those that are good to hold down. */
const HELD: ReadonlySet<string> = new Set(["next", "previous"]);

/** The keys of an external keyboard, for the screen in front: the last one that listens. */
export class Keys {
  private readonly listeners: Listener[] = [];
  private state: KeyboardState = INITIAL_KEYBOARD_STATE;
  private since = 0;

  constructor(private readonly now: () => number = Date.now) {}

  listen(listener: Listener): () => void {
    this.listeners.push(listener);
    this.state = INITIAL_KEYBOARD_STATE;
    return () => {
      this.listeners.splice(this.listeners.indexOf(listener), 1);
    };
  }

  press(key: PressedKey): void {
    const front = this.listeners.at(-1);
    if (front === undefined) return;
    if (key.ctrlKey) {
      const name = WRITING[key.code];
      if (name !== undefined) front.writing?.[name]();
      return;
    }
    // The first of two keys, and nobody pressed the other.
    if (this.now() - this.since > CHORD_TIMEOUT_MS) this.state = INITIAL_KEYBOARD_STATE;
    const { action, nextState } = resolveShortcut(key, this.state, { enabled: front.enabled });
    this.state = nextState;
    this.since = this.now();
    if (action === undefined || (key.repeat && !HELD.has(action.kind))) return;
    (front.doing[action.kind] as ((action: ShortcutAction) => void) | undefined)?.(action);
  }
}
