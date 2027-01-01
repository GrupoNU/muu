import { afterEach, describe, expect, it, vi } from "vitest";

import { formatDate, formatListDate } from "./format";

const DATE = new Date("2026-08-20T15:04:00Z");
const DAY = { day: "numeric", month: "short", timeZone: "UTC" } as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("formatDate", () => {
  it("says what a new format says, and makes each one once", () => {
    const made = vi.spyOn(Intl, "DateTimeFormat");
    const said = [1, 2, 3].map(() => formatDate(DATE, "es-AR", DAY));
    expect(made).toHaveBeenCalledTimes(1);
    made.mockRestore();
    expect(new Set(said)).toEqual(new Set([new Intl.DateTimeFormat("es-AR", DAY).format(DATE)]));
  });

  it("does not give the one of another language nor of another shape", () => {
    expect(formatDate(DATE, "en-US", DAY)).toBe("Aug 20");
    expect(formatDate(DATE, "en-US", { ...DAY, year: "numeric" })).toBe("Aug 20, 2026");
    expect(formatDate(DATE, "es-AR", DAY)).not.toBe("Aug 20");
  });

  it("makes another one when the phone goes to another time zone", () => {
    formatDate(DATE, "pt-BR", DAY);
    const made = vi.spyOn(Intl, "DateTimeFormat");
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-777);
    formatDate(DATE, "pt-BR", DAY);
    expect(made).toHaveBeenCalledTimes(1);
  });
});

it("keeps the rule of the list: an hour today, a day this year, and the year before that", () => {
  const now = new Date(2026, 7, 20, 20, 0);
  const at = (...when: [number, number, number, number, number]): string => formatListDate(new Date(...when).toISOString(), "en-US", now);
  expect(at(2026, 7, 20, 9, 5)).toMatch(/^09:05\sAM$/);
  expect(at(2026, 2, 3, 9, 5)).toBe("Mar 3");
  expect(at(2025, 2, 3, 9, 5)).toBe("Mar 3, 2025");
});
