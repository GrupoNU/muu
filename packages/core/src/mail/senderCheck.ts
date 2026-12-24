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
 * "unverified" only on the server's word. A message it never checked, such as
 * one written inside the same server, is "unknown", and nothing is said of it.
 */
export type SenderCheck = "verified" | "unverified" | "unknown";

export const isUnverified = (email: Email): boolean => checkSender(email) === "unverified";

export function checkSender(email: { readonly headers?: Email["headers"] | null }): SenderCheck {
  // A server says null for a message it has no headers of.
  const headers = email.headers ?? [];
  const ours = ownNames(headers);
  const results = headers
    .filter(({ name }) => name.toLowerCase() === "authentication-results")
    .map(({ value }) => readResults(value))
    .filter(({ by }) => ours.has(by));
  if (results.length === 0) return "unknown";
  const passed = results.every(({ methods }) => {
    const dmarc = methods.find(({ method }) => method === "dmarc")?.result;
    if (dmarc === "pass" || dmarc === "fail") return dmarc === "pass";
    // The sender's domain publishes no rule: any of the two checks will do.
    return methods.some(({ method, result }) => (method === "spf" || method === "dkim") && result === "pass");
  });
  return passed ? "verified" : "unverified";
}

/**
 * The names of the mailbox's server. The first `Received` is the delivery to
 * the mailbox; when that came over LMTP, the one below is the same server
 * taking the message from outside.
 */
function ownNames(headers: readonly EmailHeader[]): ReadonlySet<string> {
  const received = headers.filter(({ name }) => name.toLowerCase() === "received").map(({ value }) => value);
  const [delivery = "", arrival = ""] = received;
  const names = [hostAfter("by", delivery)];
  if (/\bwith\s+LMTPS?A?\b/i.test(delivery)) names.push(hostAfter("from", delivery), hostAfter("by", arrival));
  return new Set(names.filter((name) => name !== ""));
}

const hostAfter = (word: "by" | "from", received: string): string =>
  new RegExp(`(?:^|\\s)${word}\\s+([a-z0-9._-]+)`, "i").exec(withoutComments(received))?.[1]?.toLowerCase() ?? "";

interface Result {
  readonly method: string;
  readonly result: string;
}

function readResults(value: string): { readonly by: string; readonly methods: readonly Result[] } {
  const [id = "", ...rest] = withoutComments(value).split(";");
  return {
    by: id.trim().split(/\s/)[0]?.toLowerCase() ?? "",
    methods: rest.flatMap((part) => {
      const [method = "", result = ""] = (/^[^\s]+/.exec(part.trim())?.[0] ?? "").toLowerCase().split("=");
      return result === "" ? [] : [{ method: method.split("/")[0] ?? "", result }];
    }),
  };
}

/** Comments are free text, may hold a ";" or a verdict of their own, and nest. */
function withoutComments(value: string): string {
  let depth = 0;
  let out = "";
  for (const char of value.slice(0, 8192)) {
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += char;
  }
  return out;
}
