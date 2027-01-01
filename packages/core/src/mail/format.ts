/**
 * Formatting for the message list and reading pane.
 *
 * Locale-aware through `Intl`, which is why these take a locale rather than
 * hardcoding a pattern: "20 ago" and "Aug 20" are the same information, and
 * the pilot reads the first.
 */

/**
 * The date a list row shows.
 *
 * Gmail's rule, copied: today shows a time, this year shows a day and month,
 * older shows a year. The reason it works is that the list is sorted by date,
 * so a row's date is only ever compared with its neighbours — the precision
 * you need is "how far from now", and that varies with distance.
 *
 * `now` is a parameter rather than `Date.now()` so the function is pure and a
 * test does not have to mock the clock to check the boundaries.
 */
export function formatListDate(
  isoDate: string | undefined,
  locale: string,
  now: Date = new Date(),
): string {
  if (isoDate === undefined) return "";
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return "";

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) return formatDate(date, locale, TIME);
  return formatDate(date, locale, date.getFullYear() === now.getFullYear() ? DAY : DAY_AND_YEAR);
}

const TIME = { hour: "2-digit", minute: "2-digit" } as const;
const DAY = { day: "numeric", month: "short" } as const;
const DAY_AND_YEAR = { ...DAY, year: "numeric" } as const;

const formats = new Map<string, Intl.DateTimeFormat>();
/** More than a person has in one day: past it, somebody asks for ever new ones. */
const MOST_FORMATS = 50;

/**
 * The same as a new `Intl.DateTimeFormat`, that is made once. Making one costs a
 * hundred times what using it does, more than all the rest of a row of the list, and
 * on a phone it is asked of the system each time.
 *
 * A format keeps the time zone in which it was made, so another one is made
 * when the offset of the clock changes.
 */
export function formatDate(date: Date, locale: string, options: Intl.DateTimeFormatOptions): string {
  const key = `${locale} ${new Date().getTimezoneOffset()} ${JSON.stringify(options)}`;
  let format = formats.get(key);
  if (format === undefined) {
    if (formats.size >= MOST_FORMATS) formats.clear();
    format = new Intl.DateTimeFormat(locale, options);
    formats.set(key, format);
  }
  return format.format(date);
}

/** The full, unambiguous date for a reading pane and for a row's tooltip. */
export function formatFullDate(isoDate: string | undefined, locale: string): string {
  if (isoDate === undefined) return "";
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "full",
    timeStyle: "short",
  }).format(date);
}

/**
 * A machine-readable date for `<time datetime>`.
 *
 * Returns undefined rather than a broken string for an unparseable input: an
 * invalid `datetime` attribute is worse than none, because assistive
 * technology may read it aloud.
 */
export function machineDate(isoDate: string | undefined): string | undefined {
  if (isoDate === undefined) return undefined;
  const date = new Date(isoDate);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * A human file size.
 *
 * Binary units (KiB semantics) presented with the familiar KB/MB labels, which
 * is what mail clients have always shown. Sizes are rounded to one decimal
 * above a kilobyte and to none below, because "1.0 KB" reads as false
 * precision for something that is 1,024 bytes.
 */
export function formatBytes(bytes: number | undefined, locale: string): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) {
    return `${new Intl.NumberFormat(locale).format(bytes)} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: value < 10 ? 1 : 0,
  }).format(value);
  return `${formatted} ${units[unitIndex] ?? "KB"}`;
}

/**
 * The first user-perceived character of a string.
 *
 * `str[0]` and `[...str][0]` are both wrong here in ways that show up in real
 * mail: the first takes a UTF-16 code unit and splits any non-BMP character
 * (an emoji display name renders as a replacement box), the second takes a
 * code point and still splits a grapheme cluster (a flag emoji, or a letter
 * followed by a combining accent, becomes half of itself).
 *
 * `Intl.Segmenter` with `granularity: "grapheme"` is the only correct answer,
 * and it is available in every browser this app targets. The fallback exists
 * for jsdom and other non-browser environments, where a code point is a
 * reasonable approximation.
 */
function firstGrapheme(value: string): string {
  if (value === "") return "";
  if (typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { segment } of segmenter.segment(value)) return segment;
    return "";
  }
  return Array.from(value)[0] ?? "";
}

/**
 * The initial(s) shown in a row's avatar.
 *
 * Takes the first grapheme of the first two words, which handles "Ana Gómez" →
 * "AG" and "soporte@example.com" → "S".
 */
export function initialsFor(label: string | undefined): string {
  if (label === undefined) return "";
  const cleaned = label.trim();
  if (cleaned === "") return "";
  const words = cleaned.split(/[\s.@_-]+/).filter((w) => w !== "");
  const joined = words.slice(0, 2).map(firstGrapheme).join("");
  return joined === ""
    ? firstGrapheme(cleaned).toLocaleUpperCase()
    : joined.toLocaleUpperCase();
}
