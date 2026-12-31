import { describe, expect, it } from "vitest";

import { isValidEmail } from "./addresses";
import { OUTSIDE_MOST, outsideMessage, parseMailto } from "./mailto";

const EMPTY = { to: [], cc: [], bcc: [], subject: "", body: "", cut: false };

describe("a mailto: link", () => {
  it("fills everybody, the subject and the body", () => {
    expect(
      parseMailto("MAILTO:ana@example.com,bea%40example.com?cc=c%40example.com&bcc=d@example.com&to=e@example.com&subject=Hola%20a%20todos&body=Uno%0D%0ADos"),
    ).toEqual({
      to: ["ana@example.com", "bea@example.com", "e@example.com"],
      cc: ["c@example.com"],
      bcc: ["d@example.com"],
      subject: "Hola a todos",
      body: "Uno\nDos",
      cut: false,
    });
  });

  it("leaves the plus of an address alone, and reads it as a space in words", () => {
    expect(parseMailto("mailto:ana+list@example.com?cc=bea+x@example.com&subject=stop+now")).toMatchObject({
      to: ["ana+list@example.com"],
      cc: ["bea+x@example.com"],
      subject: "stop now",
    });
  });

  it("can be for nobody yet", () => {
    expect(parseMailto("mailto:")).toEqual(EMPTY);
    expect(parseMailto("mailto:?subject=x")).toEqual({ ...EMPTY, subject: "x" });
  });

  it("is only that scheme", () => {
    for (const uri of ["", "javascript:alert(1)", "https://example.com/?mailto:a@example.com", " mailto:a@example.com", "file:///etc/hosts"]) {
      expect(parseMailto(uri), uri).toBeUndefined();
    }
  });

  it("attaches nothing and sets no other header", () => {
    expect(
      parseMailto("mailto:a@example.com?attach=/data/secret&attachment=file:///x&from=b@example.com&reply-to=c@example.com&in-reply-to=%3Cx%3E&content-type=text/html&body=x"),
    ).toEqual({ ...EMPTY, to: ["a@example.com"], body: "x" });
  });

  it("survives what is not encoded as it should", () => {
    expect(parseMailto("mailto:a@example.com?subject=100%25%zz&&=&body")).toMatchObject({ to: ["a@example.com"], subject: "100%25%zz", body: "" });
  });
});

describe("what a stranger writes", () => {
  it("never begins another header", () => {
    const { to, subject } = parseMailto("mailto:a@example.com%0D%0ABcc:evil@example.org?subject=x%0D%0ABcc:%20evil@example.org%00%E2%80%A8y")!;
    expect(subject).toBe("x Bcc: evil@example.org y");
    // It stays on the screen, and cannot be sent.
    expect(to).toEqual(["a@example.com Bcc:evil@example.org"]);
    expect(to.some(isValidEmail)).toBe(false);
  });

  it("does not hide an address behind a name", () => {
    expect(outsideMessage({ to: [`"ceo@example.com" <evil@example.org>`] }).to).toEqual(["evil@example.org"]);
  });

  it("names each person once, where they are most seen", () => {
    expect(outsideMessage({ to: ["a@example.com, A@example.com"], cc: ["b@example.com"], bcc: ["B@example.com", "a@example.com"] })).toMatchObject({
      to: ["a@example.com"],
      cc: ["b@example.com"],
      bcc: [],
    });
  });

  it("has a size, and says when it was cut", () => {
    const many = Array.from({ length: 5000 }, (_, n) => `p${n}@example.com`).join(",");
    const big = outsideMessage({ to: [many], cc: [`${"x".repeat(5000)}@example.com`], subject: "s".repeat(5000), body: "b".repeat(1_000_000) });
    expect([big.to.length, big.cc.length, big.subject.length, big.body.length, big.cut]).toEqual([OUTSIDE_MOST.people, 0, OUTSIDE_MOST.subject, OUTSIDE_MOST.body, true]);
  });

  it("does not leave half a character where it is cut, nor one that came so", () => {
    const { body } = outsideMessage({ body: `${"b".repeat(OUTSIDE_MOST.body - 1)}😀` });
    expect(body).toBe("b".repeat(OUTSIDE_MOST.body - 1));
    expect(outsideMessage({ subject: "a\ud800b\udc00c 😀" }).subject).toBe("abc 😀");
  });

  it("keeps the lines and the tabs of the text, and no other control character", () => {
    expect(outsideMessage({ body: "a\r\nb\rc\td\u0000\u001b[31m\u2028e" }).body).toBe("a\nb\nc\td[31m\ne");
  });
});
