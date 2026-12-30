import { rowDate } from "../state/rows";
import { createTranslator } from "./useStrings";

const clockOf = (region: string, hour: number): string =>
  rowDate(new Date(2026, 11, 23, hour, 5).toISOString(), region, new Date(2026, 11, 23, 21), "ayer");

describe("the app's words", () => {
  it("follows the phone's language, and keeps its region for dates", () => {
    const spanish = createTranslator(["pt-BR", "es-AR", "en-US"]);
    expect([spanish.locale, spanish.region, spanish.t("phone.compose")]).toEqual([
      "es",
      "es-AR",
      "Redactar",
    ]);
    const english = createTranslator(["en-GB"]);
    expect([english.region, english.t("phone.compose")]).toEqual(["en-GB", "Compose"]);
  });

  it("tells the time the way the phone is set to", () => {
    const at = (uses24hourClock: boolean): string =>
      clockOf(createTranslator(["es-AR"], uses24hourClock).region, 20);
    expect(at(true)).toBe("20:05");
    expect(clockOf(createTranslator(["es-AR"], true).region, 9)).toBe("9:05");
    expect(at(false)).toMatch(/^8:05/);
  });

  it("speaks the project's default when it knows none of them", () => {
    expect(createTranslator(["de-DE"]).locale).toBe("es");
  });

  it("finds shared and phone strings alike, with parameters", () => {
    const { t, format } = createTranslator(["es-AR"]);
    expect(t("action.archive")).toBe("Archivar");
    expect(format("phone.archived", 2)).toBe("2 mensajes archivados");
    expect(format("action.doneMoved", "Obras")).toBe("Movido a Obras");
  });
});
