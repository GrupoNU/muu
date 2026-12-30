import { derivePalette, type ThemeName } from "@muu/core/branding/palette";
import { AA_NORMAL_TEXT, contrastRatio } from "@muu/core/mail/labelPalette";

/**
 * The colours and measures of the approved screens.
 *
 * Neutrals are fixed here. Everything with the company's colour comes from the
 * palette of @muu/core, which adjusts it until it can be read (WCAG AA): the
 * app never uses a brand's colour as it was sent. tokens.test.ts measures the
 * pairs the screens draw.
 */
const NEUTRALS = {
  light: {
    background: "#ffffff",
    /** Behind grouped cards: settings and sheets. */
    sunk: "#f1f3f7",
    field: "#eceff4",
    raised: "#ffffff",
    text: "#2b2f3d",
    strong: "#12141d",
    muted: "#5c6273",
    line: "#e3e6ef",
    outline: "#cdd2e0",
    avatar: "#e3e6eb",
    onAvatar: "#2b2f3d",
    star: "#96601a",
    danger: "#c02b3f",
    image: "#1c5a92",
    sheet: "#12704a",
    /** Behind what asks for care. */
    caution: "#fef7ed",
    cautionLine: "#ecd5a8",
  },
  dark: {
    background: "#0f1118",
    sunk: "#0a0c12",
    field: "#1f2330",
    raised: "#1c2030",
    text: "#dfe3ee",
    strong: "#f4f6fb",
    muted: "#9aa2b8",
    line: "#262b3b",
    outline: "#3c4459",
    avatar: "#343a49",
    onAvatar: "#e6e9f2",
    star: "#e8b872",
    danger: "#ff8a95",
    image: "#7cc0f0",
    sheet: "#6fdaa8",
    caution: "#2a2215",
    cautionLine: "#5c4a24",
  },
} as const;

/** The same in both themes. */
const FIXED = {
  scrim: "rgba(12, 15, 26, 0.5)",
  snack: "#23262f",
  onSnack: "#f4f6fb",
  archive: "#12704a",
  /** Behind the other things a gesture does; what is on them is `onArchive`. */
  remove: "#b3261e",
  later: "#855800",
  other: "#1c5a92",
  onArchive: "#ffffff",
} as const;

/** Muu's own ink, for when no single company is in charge of the screen. */
export const INK = "#111418";
/** The muzzle, and nothing else (docs/brand.md). */
export const MUZZLE = "#ec6a88";

export type Colors = { readonly [K in keyof (typeof NEUTRALS)["light"]]: string } & {
  readonly [K in keyof typeof FIXED]: string;
} & {
  readonly accent: string;
  readonly onAccent: string;
  /**
   * The company's colour as text. The palette measures its accent against the
   * page only; the dark theme's cards are lighter than its page, and there the
   * accent falls short.
   */
  readonly link: string;
  /** Compose. */
  readonly container: string;
  readonly onContainer: string;
  /** The current folder, the current account, a selected conversation. */
  readonly pill: string;
  /** Secondary text on the pill. The usual grey is too weak on some of them. */
  readonly pillMuted: string;
};

const cache = new Map<string, Colors>();

export function colorsFor(scheme: ThemeName, primary: string, onPrimary?: string): Colors {
  const key = `${scheme} ${primary} ${onPrimary ?? ""}`;
  let colors = cache.get(key);
  if (colors === undefined) {
    const palette = derivePalette(primary, onPrimary)[scheme];
    const neutral = NEUTRALS[scheme];
    const readsOn = (text: string, ...grounds: readonly string[]): boolean =>
      grounds.every((ground) => contrastRatio(text, ground) >= AA_NORMAL_TEXT);
    colors = {
      ...neutral,
      ...FIXED,
      accent: palette.accent,
      onAccent: palette.onAccent,
      link:
        [palette.accent, palette.onAccentContainer].find((color) =>
          readsOn(color, neutral.background, neutral.raised),
        ) ?? neutral.strong,
      container: palette.accentContainer,
      onContainer: palette.onAccentContainer,
      pill: palette.activePill,
      pillMuted: readsOn(neutral.muted, palette.activePill) ? neutral.muted : neutral.text,
    };
    cache.set(key, colors);
  }
  return colors;
}

/** Side margin of every screen. */
export const MARGIN = 16;
/** The least a finger gets, on both platforms. */
export const TOUCH = 48;
/** From this text size on, rows and buttons change shape. */
export const LARGE_TEXT = 1.4;
