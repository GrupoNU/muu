import { textToHtml } from "@muu/core/mail/quoting";
import type { Email, EmailBodyPart } from "@muu/core/mail/types";

import { plainBody, type PlainBody } from "./plainText";

export interface MessageContent {
  /** As the sender wrote it, for sanitizeForPhone and for nothing else. */
  readonly html: string | undefined;
  readonly plain: PlainBody;
  /** The server cut it: the message goes on. */
  readonly truncated: boolean;
}

/** What a message has to be read, with its design if it has one. */
export function contentOf(email: Email): MessageContent {
  const valueOf = (part: EmailBodyPart): string => email.bodyValues?.[part.partId ?? ""]?.value ?? "";
  const parts = email.htmlBody ?? [];
  const designed = parts.some((part) => part.type === "text/html" && valueOf(part).trim() !== "");
  const used = designed ? parts : (email.textBody ?? []);
  return {
    // Pieces of one body, in order (RFC 8621 §4.1.4). Some may be plain text.
    html: designed
      ? parts
          .filter(({ type }) => type.startsWith("text/"))
          .map((part) => (part.type === "text/html" ? valueOf(part) : textToHtml(valueOf(part))))
          .join("\n")
      : undefined,
    plain: plainBody(email),
    truncated: used.some(({ partId }) => email.bodyValues?.[partId ?? ""]?.isTruncated === true),
  };
}
