import { describe, expect, it } from "vitest";

import { AA_NORMAL_TEXT, contrastRatio } from "../labelPalette";
import { darkAttribute, darkColor, darkDeclaration, parseColor } from "./darkColors";

/** Every fifteenth step of the three channels: 5832 colours. */
const EVERY: readonly string[] = (() => {
  const steps = Array.from({ length: 18 }, (_, i) => (i * 15).toString(16).padStart(2, "0"));
  return steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `#${r}${g}${b}`)));
})();
/** The app's page and its secondary text, which the message shares the screen with. */
const PAGE = "#0f1118";

describe("a message on a dark screen", () => {
  it("can be read whatever its text and its grounds were", () => {
    const against = (use: "text" | "ground") =>
      EVERY.map((hex) => darkColor(hex, use) ?? "").map((hex) => [contrastRatio(hex, "#000000"), hex] as const);
    const faintest = against("text").reduce((a, b) => (b[0] < a[0] ? b : a))[1];
    const lightest = against("ground").reduce((a, b) => (b[0] > a[0] ? b : a))[1];
    expect(contrastRatio(faintest, lightest)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
    expect(contrastRatio(faintest, PAGE)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  });

  it("turns white into the page, and tells a card on it apart", () => {
    const page = darkColor("#ffffff", "ground") ?? "";
    const card = darkColor("#f0f2f5", "ground") ?? "";
    expect(contrastRatio(page, PAGE)).toBeLessThan(1.1);
    expect(contrastRatio(card, page)).toBeGreaterThan(1.03);
  });

  it("does not let see-through text fade away", () => {
    const text = darkColor("rgba(0,0,0,0.1)", "text") ?? "";
    expect(contrastRatio(text, PAGE)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
    expect(darkColor("transparent", "text")).toBeUndefined();
    expect(darkColor("rgba(0,0,0,0)", "ground")).toBe("transparent");
  });
});

describe("a declaration", () => {
  it("changes the colour and nothing else", () => {
    expect(darkDeclaration("border-bottom", "1px solid #ccc")).toMatch(/^1px solid #[0-9a-f]{6}$/);
    expect(darkDeclaration("background", "#ffffff none")).toMatch(/^#[0-9a-f]{6} none$/);
    expect(darkDeclaration("padding", "8px")).toBe("8px");
    expect(darkDeclaration("border", "0")).toBe("0");
    expect(darkDeclaration("color", "inherit")).toBe("inherit");
  });

  it("is dropped when the colour is the system's or nobody's", () => {
    // Outlook writes `windowtext` everywhere; on a light WebView it is black.
    for (const value of ["windowtext", "initial", "#12", "chucknorris", "hsl(a,b,c)"]) {
      expect(darkDeclaration("color", value), value).toBeUndefined();
    }
    expect(darkDeclaration("background", "window")).toBeUndefined();
    expect(darkDeclaration("border", "1px solid windowtext")).toBeUndefined();
  });

  it("reads the old attributes as a browser does", () => {
    expect(darkAttribute("FFFFFF", "ground")).toBe(darkColor("#ffffff", "ground"));
    expect(darkAttribute(" #333 ", "text")).toBe(darkColor("#333333", "text"));
  });
});

describe("reading a colour", () => {
  it.each([
    ["Red", "#ff0000", 1],
    ["#abc", "#aabbcc", 1],
    ["#11223380", "#112233", 128 / 255],
    ["rgb(255, 0, 10)", "#ff000a", 1],
    ["rgba(0 0 0 / 50%)", "#000000", 0.5],
    ["rgb(100%, 0%, 0%)", "#ff0000", 1],
    ["hsl(120, 100%, 25%)", "#008000", 1],
    ["rgb(999, -5, 0)", "#ff0000", 1],
  ])("%s", (value, hex, alpha) => {
    expect(parseColor(value)).toEqual({ hex, alpha });
  });

  it("understands nothing else", () => {
    for (const value of ["", "url(x)", "rgb(1,2)", "#12345", "var(--x)", "rgb(calc(1),2,3)"]) {
      expect(parseColor(value), value).toBeUndefined();
    }
  });
});
