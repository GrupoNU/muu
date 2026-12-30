import { describe, expect, it } from "vitest";

import { mobileLocales } from "./mobileStrings";
import { locales } from "./strings";

describe("the phone's string tables", () => {
  it("cover every locale with the same keys", () => {
    expect(Object.keys(mobileLocales).sort()).toEqual(Object.keys(locales).sort());
    expect(Object.keys(mobileLocales.es).sort()).toEqual(Object.keys(mobileLocales.en).sort());
  });

  it("do not repeat a key of the shared table", () => {
    expect(Object.keys(mobileLocales.en).filter((key) => key in locales.en)).toEqual([]);
  });

  it("do not name the product: the app's name is a build setting", () => {
    for (const table of Object.values(mobileLocales)) {
      for (const [key, value] of Object.entries(table)) {
        const text = typeof value === "function" ? (value as (v: never) => string)(1 as never) : value;
        expect(text, key).not.toMatch(/muu/i);
      }
    }
  });
});

describe("the note under the settings", () => {
  it.each(["en", "es"] as const)("names those that cannot be changed, as their rows do (%s)", (locale) => {
    const words = mobileLocales[locale];
    const note = words["phone.set.later"].toLowerCase();
    for (const row of ["notifications", "offline", "devices", "theme", "threads"] as const) {
      expect(note).toContain(words[`phone.set.${row}`].toLowerCase());
    }
  });
});
