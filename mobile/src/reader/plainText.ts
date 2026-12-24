import type { Email } from "@muu/core/mail/types";

export interface PlainBody {
  readonly text: string;
  /** The older message quoted at the end, folded until somebody asks. */
  readonly quoted: string | undefined;
  /**
   * The message only has an HTML version. This epic draws no HTML at all: that
   * needs the three layers of the security model, and is epic M8.
   */
  readonly htmlOnly: boolean;
}

/** What can be shown of a message as text, never as markup. */
export function plainBody(email: Email): PlainBody {
  const parts = email.textBody ?? [];
  const texts = parts
    .filter((part) => part.type === "text/plain" && part.partId !== null)
    .map((part) => email.bodyValues?.[part.partId ?? ""]?.value ?? "");
  if (texts.length === 0) {
    const htmlOnly = parts.some((part) => part.type === "text/html");
    return { text: "", quoted: undefined, htmlOnly };
  }
  return { ...splitQuotedText(texts.join("\n\n")), htmlOnly: false };
}

/**
 * Cuts the quoted tail of a plain-text reply.
 *
 * Only a block of `>` lines that runs to the end is a tail: an answer written
 * between quoted lines has to be read in place. The line above it that ends in
 * a colon ("On Tuesday, Ana wrote:") goes with it.
 */
export function splitQuotedText(raw: string): Pick<PlainBody, "text" | "quoted"> {
  const lines = raw.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  let start = lines.length;
  while (start > 0 && (/^\s*>/.test(lines[start - 1] ?? "") || isBlankInside(lines, start - 1))) {
    start -= 1;
  }
  if (start === lines.length) return { text: raw.trimEnd(), quoted: undefined };

  let above = start - 1;
  while (above >= 0 && lines[above]?.trim() === "") above -= 1;
  if (above >= 0 && /:\s*$/.test(lines[above] ?? "")) start = above;

  const text = lines.slice(0, start).join("\n").trimEnd();
  // A message that is nothing but a quote is shown whole.
  if (text === "") return { text: raw.trimEnd(), quoted: undefined };
  return { text, quoted: lines.slice(start).join("\n") };
}

/** A blank line between two quoted ones belongs to the quote. */
function isBlankInside(lines: readonly string[], index: number): boolean {
  return (
    lines[index]?.trim() === "" &&
    /^\s*>/.test(lines[index - 1] ?? "") &&
    /^\s*>/.test(lines[index + 1] ?? "")
  );
}

/** Blank lines separate paragraphs, which the reader spaces by itself. */
export function paragraphs(text: string): readonly string[] {
  return text.split(/\n{2,}/).filter((paragraph) => paragraph.trim() !== "");
}
