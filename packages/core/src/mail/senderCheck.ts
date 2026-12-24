/**
 * Did the receiving server manage to check who sent this message?
 *
 * It says so in `Authentication-Results` (RFC 8601), and so can the sender: the
 * header is text like any other, and a message may arrive carrying several.
 * Only what this mailbox's own server wrote counts, and it is told apart by its
 * name, taken from the `Received` lines that server put on top, above anything
 * the sender could write.
 *
 * Every result under that name has to pass. When the server did check, its own
 * result is among them, so a forged one can add a warning and never take it
 * away. When it did not check, a forged "pass" changes nothing either: there
 * was no warning, and "verified" is never shown as a promise.
 */

import type { Email, EmailHeader } from "./types";

/**
 * - "confirmed": the domain written in the message says it is its own (DMARC).
 * - "checked": some domain sent it or signed it, and it may be another one.
 * - "unverified": the server looked, and nothing passed.
 * - "unknown": it never looked, as with mail written inside the same server.
 *   Nothing is said of it: nobody is accused without the server's word.
 */
export type SenderCheck = "confirmed" | "checked" | "unverified" | "unknown";

export function checkSender(email: { readonly headers?: Email["headers"] | null }): SenderCheck {
  // A server says null for a message it has no headers of.
  const headers = email.headers ?? [];
  const all = headers.filter(({ name }) => name.toLowerCase() === "authentication-results");
  if (all.length === 0) return "unknown";
  const ours = ownNames(headers);
  // Lines that cannot be read tell nobody apart. The sender may have made them so.
  if (ours === undefined) return "unverified";
  const results = all.map(({ value }) => readResults(value)).filter(({ by }) => ours.has(by));
  if (results.length === 0) return "unknown";
  const checks = results.map(({ methods }): SenderCheck => {
    const dmarc = methods.find(({ method }) => method === "dmarc")?.result;
    if (dmarc === "pass") return "confirmed";
    if (dmarc === "fail") return "unverified";
    const passed = methods.some(({ method, result }) => (method === "spf" || method === "dkim") && result === "pass");
    return passed ? "checked" : "unverified";
  });
  return checks.includes("unverified") ? "unverified" : checks.includes("checked") ? "checked" : "confirmed";
}

/**
 * The names of the mailbox's server. The first `Received` is the delivery to
 * the mailbox; when that came over LMTP, the one below is the same server
 * taking the message from outside. Undefined when one of them cannot be read.
 */
function ownNames(headers: readonly EmailHeader[]): ReadonlySet<string> | undefined {
  const received = headers.filter(({ name }) => name.toLowerCase() === "received").map(({ value }) => readReceived(value));
  const [delivery, arrival] = received;
  if (delivery === undefined) return undefined;
  if (!delivery.lmtp) return new Set([delivery.by]);
  // Handed over by another program of the same server, or it would not be LMTP.
  if (received.length > 1 && arrival === undefined) return undefined;
  return new Set([delivery.by, delivery.from, arrival?.by ?? ""].filter((name) => name !== ""));
}

interface Received {
  readonly from: string;
  readonly by: string;
  readonly lmtp: boolean;
}

/**
 * "from NAME (what the server saw) by HOST with PROTOCOL...", by position. The
 * sender chooses NAME, and "by" is a name like any other: searching for the word
 * would let it say who we are.
 */
function readReceived(value: string): Received | undefined {
  const words = withoutComments(value)?.trim().split(/\s+/) ?? [];
  const from = words[0]?.toLowerCase() === "from" ? (words[1] ?? "") : "";
  const rest = from === "" ? words : words.slice(2);
  // A Dovecot without a name of its own writes "by with LMTP".
  if (/^by with LMTP/i.test(rest.join(" "))) return { from: from.toLowerCase(), by: "", lmtp: true };
  const [word = "", by = "", ...more] = rest;
  if (word.toLowerCase() !== "by" || !HOST.test(by)) return undefined;
  const at = more.findIndex((one) => one.toLowerCase() === "with");
  return { from: from.toLowerCase(), by: by.toLowerCase(), lmtp: at === 0 && /^LMTPS?A?;?$/i.test(more[1] ?? "") };
}

const HOST = /^[a-z0-9._-]+$/i;

interface Result {
  readonly method: string;
  readonly result: string;
}

function readResults(value: string): { readonly by: string; readonly methods: readonly Result[] } {
  const [id = "", ...rest] = (withoutComments(value) ?? "").split(";");
  return {
    by: id.trim().split(/\s/)[0]?.toLowerCase() ?? "",
    methods: rest.flatMap((part) => {
      const [method = "", result = ""] = (/^[^\s]+/.exec(part.trim())?.[0] ?? "").toLowerCase().split("=");
      return result === "" ? [] : [{ method: method.split("/")[0] ?? "", result }];
    }),
  };
}

/** Comments are free text, may hold a ";" or a verdict of their own, and nest. Undefined when they do not close. */
function withoutComments(value: string): string | undefined {
  let depth = 0;
  let out = "";
  for (const char of value.slice(0, 8192)) {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (depth === 0) out += char;
    if (depth < 0) return undefined;
  }
  return depth === 0 ? out : undefined;
}
