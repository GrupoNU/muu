import type { Email, EmailBodyPart } from "@muu/core/mail/types";

import { paragraphs, plainBody, splitQuotedText } from "./plainText";

const email = (type: string, value: string): Email =>
  ({
    id: "1",
    textBody: [{ partId: "1", type } as EmailBodyPart],
    bodyValues: { "1": { value, isEncodingProblem: false, isTruncated: false } },
  });

describe("the quoted tail", () => {
  it("folds with the line that introduces it", () => {
    expect(splitQuotedText("Dale.\n\nEl martes Ana escribió:\n> ¿Vamos?\n>\n> Ana\n")).toEqual({
      text: "Dale.",
      quoted: "El martes Ana escribió:\n> ¿Vamos?\n>\n> Ana",
    });
  });

  it("stays when the answer is written between the quotes", () => {
    const text = "> ¿A las 8?\nMejor a las 9.";
    expect(splitQuotedText(text)).toEqual({ text, quoted: undefined });
  });

  it("does not swallow a paragraph that merely ends in a colon", () => {
    expect(splitQuotedText("Hola:\n\nTe cuento.").quoted).toBeUndefined();
  });

  it("shows a message that is only a quote", () => {
    expect(splitQuotedText("> solo esto")).toEqual({ text: "> solo esto", quoted: undefined });
  });
});

describe("the body as text", () => {
  it("never hands over HTML", () => {
    expect(plainBody(email("text/html", "<img src=x onerror=alert(1)>"))).toEqual({
      text: "",
      quoted: undefined,
      htmlOnly: true,
    });
  });

  it("leaves markup inside a text message as the characters it is", () => {
    expect(plainBody(email("text/plain", "<b>hola</b>")).text).toBe("<b>hola</b>");
  });

  it("splits paragraphs and keeps single line breaks", () => {
    expect(paragraphs("Hola:\n\nUno\ndos\n\n\nChau")).toEqual(["Hola:", "Uno\ndos", "Chau"]);
  });
});
