import type { Email } from "@muu/core/mail/types";

import type { AccountKey } from "./accounts";
import { compareRows, isRowUnread, makeRow, rowDate, rowText, type RowText, type RowWords } from "./rows";

const account = "a" as AccountKey;
const words: RowWords = {
  me: "yo",
  meAlone: "Yo",
  toPrefix: "Para: ",
  noRecipients: "(sin destinatarios)",
  noSubject: "(sin asunto)",
  unknownSender: "(desconocido)",
  yesterday: "ayer",
};
const own = { ownAddresses: ["ana@aurora.example.com"] };
const now = new Date(2026, 11, 23, 10, 24);
const at = (day: number, hour: number, minute = 0): string =>
  new Date(2026, 11, day, hour, minute).toISOString();

let nextId = 0;
const mail = (name: string, receivedAt: string, extra: Partial<Email> = {}): Email => {
  nextId += 1;
  return {
    id: `m${nextId}`,
    threadId: "t",
    from: [
      name === "yo"
        ? { name: "Ana", email: "ANA@aurora.example.com" }
        : { name, email: `${name.split(" ")[0]?.toLowerCase() ?? ""}@example.com` },
    ],
    receivedAt,
    keywords: { $seen: true },
    subject: "Re: Fotos de la obra",
    preview: "Subí la carpeta",
    ...extra,
  };
};
const text = (messages: Email[], role?: "sent"): RowText =>
  rowText(makeRow(account, messages[messages.length - 1]!, messages), own, words, {
    locale: "es",
    now,
    role,
  });

describe("a row's words", () => {
  it("shows one person with the full name", () => {
    expect(text([mail("Lucía Ferreyra", at(23, 10, 18))])).toEqual({
      sender: "Lucía Ferreyra",
      avatar: "Lucía Ferreyra",
      count: undefined,
      subject: "Fotos de la obra",
      preview: "Subí la carpeta",
      date: "10:18",
    });
  });

  it("shows several by given name, with me as 'yo' and the other's circle", () => {
    const row = text([
      mail("Marina Solís", at(22, 9)),
      mail("yo", at(22, 10)),
      mail("Marina Solís", at(23, 9)),
    ]);
    expect(row).toMatchObject({ sender: "Marina, yo", avatar: "Marina Solís", count: 3 });
  });

  it("keeps who started and the last two of a crowd", () => {
    const people = ["Uno A", "Dos B", "Tres C", "Cuatro D"].map((n, i) => mail(n, at(20, i)));
    expect(text(people).sender).toBe("Uno, Tres, Cuatro");
  });

  it("names the recipient in Sent", () => {
    const sent = mail("yo", at(23, 9), { to: [{ name: "Tomás Rivero", email: "t@example.com" }] });
    expect(text([sent], "sent")).toMatchObject({
      sender: "Para: Tomás Rivero",
      avatar: "Tomás Rivero",
    });
    expect(text([sent])).toMatchObject({ sender: "Yo" });
  });

  it("has words for a missing subject and a missing sender", () => {
    const bare = mail("x", at(23, 9), { subject: null, from: null });
    expect(text([bare])).toMatchObject({ subject: "(sin asunto)", sender: "(desconocido)" });
  });
});

describe("a row's date", () => {
  it.each([
    [at(23, 9, 5), "9:05"],
    [at(22, 23, 59), "ayer"],
    [at(21, 12), "21 dic"],
    [new Date(2025, 5, 1).toISOString(), "1 jun 2025"],
    ["nonsense", ""],
    [undefined, ""],
  ])("%s reads %s", (iso, expected) => {
    expect(rowDate(iso, "es", now, "ayer")).toBe(expected);
  });

  it("knows yesterday across a year", () => {
    expect(rowDate(at(31, 20), "es", new Date(2027, 0, 1, 8), "ayer")).toBe("ayer");
  });
});

describe("rows", () => {
  it("are unread when any message is, and sort newest first", () => {
    const old = makeRow(account, mail("A B", at(20, 1), { threadId: "1" }), []);
    const fresh = makeRow(account, mail("C D", at(21, 1), { threadId: "2", keywords: {} }), []);
    expect([old, fresh].sort(compareRows)).toEqual([fresh, old]);
    expect([isRowUnread(old), isRowUnread(fresh)]).toEqual([false, true]);
  });
});
