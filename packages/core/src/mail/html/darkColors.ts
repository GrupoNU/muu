/**
 * The colours of a message, for a dark screen.
 *
 * A message sets some colours and takes the rest for granted: black on white.
 * Darkening only what it says leaves black text on a dark page, and keeping what
 * it says leaves white boxes. So every colour is moved, by what it is used for:
 * text to a range of light tones, grounds to a range of dark ones, each keeping
 * its hue and its place among the others.
 *
 * The two ranges never come closer than WCAG AA asks for. ANY text of the
 * message is therefore readable on ANY ground of the message, without knowing
 * which one ends up behind which: `darkColors.test.ts` measures the worst pair.
 */

import { compositeOver, hexToOklch, oklchToHex } from "../../branding/palette";

export type ColorUse = "text" | "ground" | "border";

/** How light each use may be (OKLCH lightness), by the original's own. */
const TONES: Readonly<Record<ColorUse, (lightness: number) => number>> = {
  // Black turns almost white, greys stay secondary, and white stays white.
  text: (l) => (l < 0.6 ? 0.93 - 0.18 * l : 0.822 + (l - 0.6) * 0.35),
  // White turns into the page, and the light greys part from it quickly: they
  // are the cards.
  ground: (l) => (l >= 0.6 ? 0.18 + 0.16 * ((1 - l) / 0.4) ** 0.6 : 0.16 + l * 0.3),
  border: (l) => 0.5 - l * 0.18,
};

/** Strong colours glow on a dark screen. */
const MAX_CHROMA: Readonly<Record<ColorUse, number>> = { text: 0.13, ground: 0.09, border: 0.08 };

/** One colour of a message, or undefined when it says nothing this understands. */
export function darkColor(value: string, use: ColorUse): string | undefined {
  const color = parseColor(value);
  if (color === undefined) return undefined;
  if (color.alpha === 0) return use === "text" ? undefined : "transparent";
  // Whatever shows through, showed through on white.
  const solid = compositeOver(color.hex, color.alpha, "#ffffff");
  const { l, c, h } = hexToOklch(solid);
  return oklchToHex({ l: TONES[use](Math.min(1, l)), c: Math.min(c * 0.85, MAX_CHROMA[use]), h });
}

/** The old attributes also take a hexadecimal colour without its "#". */
export function darkAttribute(value: string, use: ColorUse): string | undefined {
  const text = value.trim();
  return darkColor(/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text) ? `#${text}` : text, use);
}

const PROPERTY_USE: Readonly<Record<string, ColorUse>> = {
  color: "text",
  "text-decoration-color": "text",
  background: "ground",
  "background-color": "ground",
};

/**
 * One declaration that already passed the policy (`sanitizeStyleValue`), for a
 * dark screen. Undefined drops it: a colour that cannot be read is worth less
 * than the one it would inherit.
 */
export function darkDeclaration(property: string, value: string): string | undefined {
  const use = PROPERTY_USE[property] ?? (property.startsWith("border") ? "border" : undefined);
  if (use === undefined) return value;
  if (property === "color") return INHERITS.test(value) ? "inherit" : darkColor(value, "text");
  let known = true;
  const changed = value.replace(COLOR_TOKEN, (token) => {
    if (isColorName(token) || !/^[a-z-]+$/i.test(token)) {
      const dark = darkColor(token, use);
      if (dark === undefined) known = false;
      return dark ?? token;
    }
    // A keyword that is no colour of ours: `solid`, `none`, `1px`... or one
    // the system decides, which would be a light one.
    if (SYSTEM_COLOR.test(token)) known = false;
    return token;
  });
  return known ? changed : undefined;
}

const INHERITS = /^(?:inherit|currentcolor)$/i;
/** `initial` is black, and the rest is whatever the system says. */
const SYSTEM_COLOR = /^(?:initial|unset|revert|revert-layer|canvas|canvastext|linktext|visitedtext|activetext|buttonface|buttontext|buttonborder|field|fieldtext|highlight|highlighttext|selecteditem|selecteditemtext|mark|marktext|graytext|accentcolor|accentcolortext|window|windowtext|windowframe|infobackground|infotext|menu|menutext|scrollbar|threed[a-z]+|activeborder|activecaption|appworkspace|background|buttonhighlight|buttonshadow|captiontext|inactive[a-z]+|-[a-z-]+)$/i;
const COLOR_TOKEN = /#[0-9a-f]+|(?:rgb|hsl)a?\([^)]*\)|[a-z-]+/gi;

export interface ParsedColor {
  readonly hex: string;
  /** From 0 to 1. */
  readonly alpha: number;
}

export function parseColor(raw: string): ParsedColor | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "transparent") return { hex: "#000000", alpha: 0 };
  const named = NAMED.get(value);
  if (named !== undefined) return { hex: named, alpha: 1 };
  const digits = /^#([0-9a-f]{3,8})$/.exec(value)?.[1];
  if (digits !== undefined) {
    const full = digits.length <= 4 ? [...digits].map((d) => d + d).join("") : digits;
    if (full.length !== 6 && full.length !== 8) return undefined;
    return { hex: `#${full.slice(0, 6)}`, alpha: full.length === 8 ? parseInt(full.slice(6), 16) / 255 : 1 };
  }
  const call = /^(rgb|hsl)a?\(([^)]*)\)$/.exec(value);
  if (call === null) return undefined;
  const parts = (call[2] ?? "").split(/[\s,/]+/).filter((part) => part !== "");
  if (parts.length < 3 || parts.length > 4) return undefined;
  const numbers = parts.map((part) => (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:%|deg)?$/.test(part) ? parseFloat(part) : NaN));
  if (numbers.some(Number.isNaN)) return undefined;
  const [a = 0, b = 0, c = 0, d = 1] = numbers;
  const alpha = clamp(parts[3]?.endsWith("%") === true ? d / 100 : d, 1);
  if (call[1] === "hsl") return { hex: hslToHex(a, clamp(b, 100) / 100, clamp(c, 100) / 100), alpha };
  const channel = (number: number, part = ""): string => byte(part.endsWith("%") ? number * 2.55 : number);
  return { hex: `#${channel(a, parts[0])}${channel(b, parts[1])}${channel(c, parts[2])}`, alpha };
}

const clamp = (value: number, max: number): number => Math.min(max, Math.max(0, value));
const byte = (value: number): string => Math.round(clamp(value, 255)).toString(16).padStart(2, "0");

function hslToHex(hue: number, s: number, l: number): string {
  const h = ((hue % 360) + 360) % 360;
  const channel = (n: number): string => {
    const k = (n + h / 30) % 12;
    return byte(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

const isColorName = (token: string): boolean => {
  const name = token.toLowerCase();
  return name === "transparent" || NAMED.has(name);
};

/** CSS Color 4 §6.1, name and value. */
const NAMED: ReadonlyMap<string, string> = new Map(
  (
    "aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 " +
    "black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 " +
    "chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff " +
    "darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 " +
    "darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 " +
    "darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f " +
    "darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 " +
    "dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc " +
    "ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 " +
    "honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa " +
    "lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff " +
    "lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 " +
    "lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 " +
    "lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 " +
    "mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 " +
    "mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 " +
    "midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 " +
    "oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa " +
    "palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f " +
    "pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f " +
    "royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee " +
    "sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa " +
    "springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 " +
    "violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32"
  )
    .match(/\S+ \S+/g)
    ?.map((pair) => pair.split(" "))
    .map(([name = "", hex = ""]) => [name, `#${hex}`] as const),
);
