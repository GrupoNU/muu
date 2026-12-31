import { DENSITIES, THEMES, type Density, type Theme } from "@muu/core/mail/prefs";

/** What a gesture can do to a conversation (canon 08 §5.2 and §5.3: the set of both systems). */
export const SWIPES = ["archive", "delete", "read", "move", "snooze", "mute", "none"] as const;
export type Swipe = (typeof SWIPES)[number];
export type Side = "left" | "right";
export type Removal = "archive" | "delete";

export interface PhoneSettings {
  /** "When removing messages, I prefer to…": also what a gesture does until another is chosen. */
  readonly removal: Removal;
  /** By where the finger goes. Undefined: nobody chose, and it follows `removal`. */
  readonly swipes: Readonly<Partial<Record<Side, Swipe>>>;
  /**
   * Of this phone, as in Gmail's app (canon 08 §14 and §20 of its decisions), and not the
   * webmail's: there it starts light, and a phone starts as its system is.
   */
  readonly theme: Theme;
  /** How much a row of the list says. Of this phone too: the screen is another one. */
  readonly density: Density;
  /** Of the messages that did not leave, the ones the person said they saw. */
  readonly unsentSeen: readonly string[];
}

/** A small place that keeps text between two runs, at once. */
export interface Keep {
  readonly read: () => string | null;
  readonly write: (text: string) => void;
}

const DEFAULTS: PhoneSettings = { removal: "archive", swipes: {}, theme: "system", density: "default", unsentSeen: [] };

const oneOf = <T extends string>(known: readonly T[], value: unknown): T | undefined => known.find((one) => one === value);

/** What is not understood is as if nobody had chosen it. */
function parse(text: string | null): PhoneSettings {
  try {
    const { removal, swipes, theme, density, unsentSeen } = JSON.parse(text ?? "{}") as { readonly removal?: unknown; readonly theme?: unknown; readonly density?: unknown; readonly swipes?: Record<string, unknown>; readonly unsentSeen?: unknown };
    const left = oneOf(SWIPES, swipes?.left);
    const right = oneOf(SWIPES, swipes?.right);
    return {
      removal: oneOf(["archive", "delete"], removal) ?? DEFAULTS.removal,
      swipes: { ...(left === undefined ? {} : { left }), ...(right === undefined ? {} : { right }) },
      theme: oneOf(THEMES, theme) ?? DEFAULTS.theme,
      density: oneOf(DENSITIES, density) ?? DEFAULTS.density,
      unsentSeen: Array.isArray(unsentSeen) ? unsentSeen.filter((id): id is string => typeof id === "string") : DEFAULTS.unsentSeen,
    };
  } catch {
    return DEFAULTS;
  }
}

export const swipeOf = ({ removal, swipes }: PhoneSettings, side: Side): Swipe => swipes[side] ?? removal;

/** The settings that are of this phone, and of no account. */
export class PhoneSettingsStore {
  private state: PhoneSettings | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly keep: Keep) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): PhoneSettings => {
    if (this.state === undefined) {
      let text: string | null = null;
      try {
        text = this.keep.read();
      } catch {
        // They are preferences: the app opens without them.
      }
      this.state = parse(text);
    }
    return this.state;
  };

  change(change: Partial<PhoneSettings>): void {
    this.state = { ...this.getState(), ...change };
    try {
      this.keep.write(JSON.stringify(this.state));
    } catch {
      // It holds until the app is closed.
    }
    for (const listener of this.listeners) listener();
  }

  setSwipe(side: Side, swipe: Swipe): void {
    this.change({ swipes: { ...this.getState().swipes, [side]: swipe } });
  }
}
