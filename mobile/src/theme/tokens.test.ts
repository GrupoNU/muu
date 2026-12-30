import { AA_NORMAL_TEXT, contrastRatio } from "@muu/core/mail/labelPalette";

import { colorsFor, INK, type Colors } from "./tokens";

/** Text on ground, for every pair a screen draws. */
const PAIRS: readonly (readonly [text: keyof Colors, ground: keyof Colors])[] = [
  ["text", "background"],
  ["strong", "background"],
  ["muted", "background"],
  ["muted", "field"],
  ["muted", "sunk"],
  ["muted", "raised"],
  ["strong", "pill"],
  ["pillMuted", "pill"],
  ["text", "pill"],
  ["onAvatar", "avatar"],
  ["onContainer", "container"],
  ["link", "background"],
  ["link", "raised"],
  ["onAccent", "accent"],
  ["danger", "background"],
  ["text", "caution"],
  ["strong", "caution"],
  ["text", "field"],
  ["onSnack", "snack"],
  ["onArchive", "archive"],
  ["onArchive", "remove"],
  ["onArchive", "later"],
  ["onArchive", "other"],
];

const BRANDS = [INK, "#a63f0c", "#0b6b63", "#ffffff", "#000000", "#ffe100", "#9fe8ff", "#7f7f7f", "#ff0000"];

describe.each(["light", "dark"] as const)("the %s theme", (scheme) => {
  it.each(BRANDS)("reads with %s as the company's colour", (primary) => {
    const colors = colorsFor(scheme, primary);
    const weak = PAIRS.map(([text, ground]) => ({
      pair: `${text} on ${ground}`,
      ratio: contrastRatio(colors[text], colors[ground]),
    })).filter(({ ratio }) => ratio < AA_NORMAL_TEXT);
    expect(weak).toEqual([]);
  });

  it("shows the star at 3:1, enough for a drawing", () => {
    const colors = colorsFor(scheme, INK);
    expect(contrastRatio(colors.star, colors.background)).toBeGreaterThanOrEqual(3);
  });
});
