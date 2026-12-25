/**
 * Did the receiving server manage to check who sent this message?
 *
 * It says so in `Authentication-Results` (RFC 8601), and so can the sender: the
 * header is text like any other, and a message may arrive carrying several.
 * Only what this mailbox's own server wrote counts. Three things tell it apart:
 *
 *   - **Its name**, taken from the `Received` lines that server put on top, above
 *     anything the sender could write.
 *   - **Its place.** Above the line of the arrival nobody else can write. But a
 *     mail filter (a milter, as Rspamd in Mailcow) writes it right BELOW that
 *     line, where the message itself begins when no filter wrote anything.
 *   - So, there, **the number the server gave the message on taking it in**,
 *     which nobody knows until it is sent. Rspamd leaves it in
 *     `X-Rspamd-Queue-Id`, once. A message with several is somebody guessing, and
 *     without exactly one, that one, a "pass" in that place is not believed. A
 *     failure still is.
 *
 * Seen with Postfix 3.10 and Rspamd 4.3 as Mailcow sets them up, running and
 * stopped, and a message with forged results of its own.
 */

import type { Email, EmailHeader } from "./types";

/**
 * - "confirmed": the domain written in the message says it is its own (DMARC).
 * - "checked": some domain sent it or signed it, and it may be another one.
 * - "unverified": the server looked, and nothing passed.
 * - "unknown": it never looked, as with mail written inside the same server, or
 *   nothing proves that the result is its own.
 *   Nothing is said of it: nobody is accused without the server's word.
 */
export type SenderCheck = "confirmed" | "checked" | "unverified" | "unknown";

export function checkSender(email: { readonly headers?: Email["headers"] | null }): SenderCheck {
  // A server says null for a message it has no headers of.
  const headers = email.headers ?? [];
  if (!headers.some(({ name }) => isResult(name))) return "unknown";
  const server = readServer(headers);
  // The first line is always from who put the message here, and no sender writes
  // in it. Unreadable, it is another server's: mail brought from Gmail starts with
  // "by 2002:a05:...". This one gave no word.
  if (server === undefined) return "unknown";
  // The line of the arrival names the sender, who may have made it so.
  if (server === "unreadable") return "unverified";
  const verdictsOf = (some: readonly EmailHeader[]): readonly SenderCheck[] =>
    some
      .filter(({ name }) => isResult(name))
      .map(({ value }) => readResults(value))
      .filter(({ by }) => server.names.has(by))
      .map(({ methods }) => verdict(methods));

  const above = verdictsOf(headers.slice(0, server.arrival));
  const below = verdictsOf(filtered(headers.slice(server.arrival + 1)));
  const numbers = headers.filter(({ name }) => name.toLowerCase() === "x-rspamd-queue-id");
  const scanned = server.id !== "" && numbers.length === 1 && numbers[0]?.value.trim() === server.id;
  const believed = scanned ? below : below.map((one) => (one === "unverified" ? one : "unknown"));
  const verdicts = [...above, ...believed];
  // All of them have to pass: one that was forged can only add a doubt.
  return (["unverified", "unknown", "checked", "confirmed"] as const).find((one) => verdicts.includes(one)) ?? "unknown";
}

const isResult = (name: string): boolean => name.toLowerCase() === "authentication-results";

function verdict(methods: readonly Result[]): SenderCheck {
  // "none" on its own: nothing was looked at.
  if (methods.length === 0) return "unknown";
  const dmarc = methods.find(({ method }) => method === "dmarc")?.result;
  if (dmarc === "pass") return "confirmed";
  if (dmarc === "fail") return "unverified";
  const passed = methods.some(({ method, result }) => (method === "spf" || method === "dkim") && result === "pass");
  return passed ? "checked" : "unverified";
}

/** What filters write under the line of the arrival, up to the first header that is the message's. */
function filtered(headers: readonly EmailHeader[]): readonly EmailHeader[] {
  const end = headers.findIndex(({ name }) => !/^(?:authentication-results|arc-.+|dkim-signature|x-(?:spam|rspamd).*)$/i.test(name));
  return end < 0 ? headers : headers.slice(0, end);
}

interface Server {
  readonly names: ReadonlySet<string>;
  /** Which header is the line of the arrival. */
  readonly arrival: number;
  /** The number the message was given then. */
  readonly id: string;
}

/**
 * The mailbox's server. The first `Received` is the delivery to the mailbox;
 * when that came over LMTP, the one below is the same server taking the message
 * from outside. Undefined when the delivery cannot be read, and "unreadable" when
 * the arrival below it cannot.
 */
function readServer(headers: readonly EmailHeader[]): Server | "unreadable" | undefined {
  const lines = headers.flatMap(({ name, value }, index) => (name.toLowerCase() === "received" ? [{ index, value }] : []));
  const [first, second] = lines;
  const delivery = first === undefined ? undefined : readReceived(first.value);
  if (first === undefined || delivery === undefined) return undefined;
  if (!delivery.lmtp) return { names: new Set([delivery.by]), arrival: first.index, id: delivery.id };
  // Written in this server: it did not arrive, and nobody checked it.
  if (second === undefined) return { names: new Set(), arrival: first.index, id: "" };
  const arrival = readReceived(second.value);
  if (arrival === undefined) return "unreadable";
  const names = [delivery.by, delivery.from, arrival.by].filter((name) => name !== "");
  return { names: new Set(names), arrival: second.index, id: arrival.id };
}

interface Received {
  readonly from: string;
  readonly by: string;
  readonly lmtp: boolean;
  readonly id: string;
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
  if (/^by with LMTP/i.test(rest.join(" "))) return { from: from.toLowerCase(), by: "", lmtp: true, id: "" };
  const [word = "", by = "", ...more] = rest;
  if (word.toLowerCase() !== "by" || !HOST.test(by)) return undefined;
  // "with PROTOCOL id NUMBER", and nothing else in between.
  const [withWord = "", protocol = "", idWord = "", id = ""] = more;
  const said = withWord.toLowerCase() === "with";
  return {
    from: from.toLowerCase(),
    by: by.toLowerCase(),
    lmtp: said && /^LMTPS?A?;?$/i.test(protocol),
    id: said && idWord.toLowerCase() === "id" ? id.replace(/;$/, "") : "",
  };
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
