import { filtersOf, withDays, withEverything, type FilterId } from "./searchFilters";
import { markedOf, plain, typedIn } from "./marks";

const NOW = new Date(Date.UTC(2026, 11, 30, 15));
const filter = (text: string, id: FilterId) => filtersOf(text, true, NOW).find((one) => one.id === id);

describe("the filters", () => {
  it("write operators, and read themselves from the text", () => {
    expect(filter("casa", "unread")).toMatchObject({ value: undefined, tap: { kind: "run", text: "is:unread casa" } });
    expect(filter("is:unread casa", "unread")).toMatchObject({ value: { kind: "on" }, without: "casa" });
    expect(filter("casa", "attachment")?.tap).toEqual({ kind: "run", text: "has:attachment casa" });
    expect(filter("casa", "from")?.tap).toEqual({ kind: "write", text: "casa from:" });
    expect(filter("", "label")?.tap).toEqual({ kind: "write", text: "label:" });
    expect(filter('from:ana to:luis "casa rivas"', "from")).toMatchObject({ value: { kind: "text", text: "ana" }, without: 'to:luis "casa rivas"' });
  });

  it("show the ones that are on first, and none beside an OR", () => {
    expect(filtersOf("has:attachment label:Obras", true, NOW).map(({ id }) => id)).toEqual(["label", "attachment", "from", "to", "date", "unread"]);
    expect(filtersOf("", false, NOW).map(({ id }) => id)).toEqual(["from", "to", "attachment", "date", "unread"]);
    expect(filtersOf("casa OR patio", true, NOW)).toEqual([]);
  });

  it("know the days that were chosen, and the dates that were typed", () => {
    expect(withDays("casa", 7, NOW)).toBe("after:2026/12/23 casa");
    for (const days of [7, 30, 90, 365]) expect(filter(withDays("casa", days, NOW), "date")?.value).toEqual({ kind: "days", days });
    expect(filter("casa newer_than:30d", "date")).toMatchObject({ value: { kind: "days", days: 30 }, without: "casa" });
    expect(filter("before:2026/12/01", "date")?.value).toEqual({ kind: "dates", after: undefined, before: "2026-12-01T00:00:00.000Z" });
  });

  it("keep what could not be used, to go on naming it", () => {
    expect(filter("filename:pdf casa", "unread")?.tap).toEqual({ kind: "run", text: "is:unread casa filename:pdf" });
    expect(withEverything("casa from:")).toBe("in:anywhere casa");
    expect(filter("in:anywhere casa", "anywhere")?.without).toBe("casa");
  });
});

describe("the words that were found", () => {
  it("are marked, and markup in a message is text", () => {
    const { subject, preview } = markedOf({ emailId: "1", subject: "Re: <mark>Casa</mark> Rivas", preview: "&lt;script&gt;x&lt;/script&gt; la <mark>casa</mark>\n&amp; el patio" });
    expect(subject).toEqual([{ text: "Casa", isMatch: true }, { text: " Rivas", isMatch: false }]);
    expect(plain(preview!)).toBe("<script>x</script> la casa & el patio");
  });

  it("are near the start of the line", () => {
    const { preview } = markedOf({ emailId: "1", subject: undefined, preview: "Te mando la versión 3, con la escalera corrida hacia el <mark>patio</mark> de atrás" });
    expect(plain(preview!)).toBe("…corrida hacia el patio de atrás");
  });

  it("are left alone when nothing was", () => {
    expect(markedOf({ emailId: "1", subject: "Casa", preview: undefined })).toEqual({ subject: undefined, preview: undefined });
    expect(markedOf(undefined)).toEqual({ subject: undefined, preview: undefined });
  });
});

it("knows the part of a suggestion that was typed, whatever its accents", () => {
  const match = (text: string, typed: string) => typedIn(text, typed).find(({ isMatch }) => isMatch)?.text;
  expect(match("Lucía Ferreyra", "luci")).toBe("Lucí");
  expect(match("entrega lunes", "lu")).toBe("lu");
  expect(match("lucia@example.com", "exa")).toBe("exa");
  expect(match("Ana (obra)", "(o")).toBe("(o");
  expect(match("is:unread", "is:un")).toBe("is:un");
  expect(match("El patio", "tio")).toBeUndefined();
  expect(plain(typedIn("Lucía", "z"))).toBe("Lucía");
});
