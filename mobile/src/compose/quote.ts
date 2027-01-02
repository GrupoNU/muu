import { normalizeCid } from "@muu/core/mail/html/cid";
import { formatAddress, wireToChips } from "@muu/core/mail/addresses";
import { messageIdOf } from "@muu/core/mail/delivery";
import {
  attributionFor,
  escapeHtml,
  forwardSubject,
  quoteText,
  replyHeaders,
  replySubject,
  textToHtml,
} from "@muu/core/mail/quoting";
import { addressedAs, replyTargets } from "@muu/core/mail/replyTargets";
import type { Email, EmailAddress, EmailBodyPart } from "@muu/core/mail/types";

import { contentOf } from "../reader/content";
import { fileName, isBlocked } from "../reader/files";
import { sanitizeForSending } from "../reader/html/sanitize";
import type { AccountRef } from "../state/accounts";
import type { DraftFile, LocalDraft, Person, Quote, SignatureText } from "./draft";
import { fromHtml, plain } from "./richText";

/** How the lines of a quotation are worded, in the language of whoever answers. */
export interface QuoteWords {
  readonly wrote: (date: string, sender: string) => string;
  readonly forwarded: string;
  readonly from: string;
  readonly date: string;
  readonly subject: string;
  readonly to: string;
  readonly cc: string;
  readonly formatDate: (isoDate: string | undefined) => string;
  /** Said where the server cut a very long message. */
  readonly cut: string;
}

export interface Beginning {
  readonly account: AccountRef;
  readonly id: string;
  readonly now: number;
  /** A name for each file: they have to be told apart. */
  readonly newId: () => string;
  /** Every address of the account, the default one first, with its identity. */
  readonly identities: readonly { readonly id: string; readonly email: string }[];
  readonly ownAddresses: readonly string[];
  readonly signature: SignatureText | undefined;
}

export interface Started {
  readonly draft: LocalDraft;
  readonly quote: Quote | undefined;
}

/** With the address that is shown as it opens: the server may give them in another order by the time it leaves. */
const blank = ({ account, id, now, signature, identities: [first] }: Beginning): LocalDraft => ({
  version: 1,
  id,
  account,
  ...(first === undefined ? {} : { identityId: first.id }),
  intent: "new",
  to: [],
  cc: [],
  bcc: [],
  typed: {},
  subject: "",
  body: plain(""),
  ...(signature === undefined ? {} : { signature }),
  files: [],
  edits: 0,
  updatedAt: now,
});

export const newMessage = (beginning: Beginning): Started => ({ draft: blank(beginning), quote: undefined });

const people = (chips: readonly { readonly name: string | undefined; readonly email: string }[]): readonly Person[] =>
  chips.map(({ name, email }) => ({ name: name ?? null, email }));

const listed = (addresses: readonly EmailAddress[] | null | undefined): string => (addresses ?? []).map(({ name, email }) => formatAddress({ name: name ?? undefined, email })).join(", ");

/** The original, clean, with the pictures inside it that have to go along. */
function originalOf(email: Email, words: QuoteWords): { html: string; text: string; cids: ReadonlySet<string> } {
  const { html, plain: body, truncated } = contentOf(email);
  const said = [body.text, body.quoted].filter((part) => part !== undefined && part !== "").join("\n");
  const cut = truncated ? words.cut : "";
  const cids = new Set((email.attachments ?? []).flatMap(({ cid, blobId }) => (cid === null || blobId === null ? [] : [normalizeCid(cid)])));
  if (html === undefined) return { html: textToHtml(said) + textToHtml(cut), text: said + (cut && `\n${cut}`), cids: new Set() };
  let clean;
  try {
    clean = sanitizeForSending(html, (cid) => cids.has(cid));
  } catch {
    // What nobody can draw is quoted as text.
    const text = said || (email.preview ?? "");
    return { html: textToHtml(text), text, cids: new Set() };
  }
  return {
    html: clean.html + (cut && `<div>${escapeHtml(cut)}</div>`),
    text: (said || clean.text) + (cut && `\n${cut}`),
    cids: clean.cids,
  };
}

const fileOf = (part: EmailBodyPart, id: string, cid?: string): DraftFile[] =>
  part.blobId === null
    ? []
    : [{
        id,
        name: fileName(part),
        type: part.type,
        size: part.size,
        blobId: part.blobId,
        ...(cid === undefined ? {} : { cid }),
        // Said now, and not when the server refuses the whole message.
        ...(isBlocked(part) ? { problem: "blocked" as const } : {}),
      }];

const shownIn = (part: EmailBodyPart, cids: ReadonlySet<string>): string | undefined => {
  const cid = part.cid === null ? undefined : normalizeCid(part.cid);
  return cid !== undefined && cids.has(cid) ? cid : undefined;
};

/** An answer to a message, to its sender or to everybody. */
export function answer(email: Email, all: boolean, beginning: Beginning, words: QuoteWords): Started {
  const own = [...new Set([...beginning.ownAddresses, ...beginning.identities.map((identity) => identity.email)])];
  const { to, cc, strangers } = replyTargets(email, own, all);
  const { inReplyTo, references } = replyHeaders(email);
  const { sentAt, sender } = attributionFor(email);
  const line = words.wrote(words.formatDate(sentAt), sender);
  const original = originalOf(email, words);
  return {
    draft: {
      ...blank(beginning),
      ...identityFor(email, beginning),
      intent: all ? "replyAll" : "reply",
      to: people(to),
      cc: people(cc),
      ...(strangers.length === 0 ? {} : { strangers }),
      subject: replySubject(email.subject),
      quoted: true,
      inReplyTo,
      references,
      files: (email.attachments ?? []).flatMap((part) => {
        const cid = shownIn(part, original.cids);
        return cid === undefined ? [] : fileOf(part, beginning.newId(), cid);
      }),
    },
    quote: {
      // As Gmail and Thunderbird write it, which is what other programs fold.
      html:
        `<div><div>${escapeHtml(line)}</div>` +
        `<blockquote type="cite" style="margin:0 0 0 0.8ex;border-left:2px solid #ccc;padding-left:1ex">${original.html}</blockquote></div>`,
      text: `${line}\n${quoteText(original.text)}`,
    },
  };
}

/** The message passed on, with its files. Nobody is written in: that is the person's to say. */
export function forward(email: Email, beginning: Beginning, words: QuoteWords): Started {
  const { sentAt } = attributionFor(email);
  const lines = [
    words.forwarded,
    `${words.from}: ${listed(email.from)}`,
    `${words.date}: ${words.formatDate(sentAt)}`,
    `${words.subject}: ${email.subject ?? ""}`,
    `${words.to}: ${listed(email.to)}`,
    ...((email.cc ?? []).length > 0 ? [`${words.cc}: ${listed(email.cc)}`] : []),
  ];
  const original = originalOf(email, words);
  return {
    draft: {
      ...blank(beginning),
      ...identityFor(email, beginning),
      intent: "forward",
      subject: forwardSubject(email.subject),
      quoted: true,
      files: (email.attachments ?? []).flatMap((part) => fileOf(part, beginning.newId(), shownIn(part, original.cids))),
    },
    quote: {
      html: `<div>${lines.map((line) => `<div>${escapeHtml(line)}</div>`).join("")}<div><br></div>${original.html}</div>`,
      text: `${lines.join("\n")}\n\n${original.text}`,
    },
  };
}

function identityFor(email: Email, { identities, ownAddresses }: Beginning): Pick<LocalDraft, "identityId"> {
  const address = addressedAs(email, [...identities.map((identity) => identity.email), ...ownAddresses]);
  const identity = identities.find((one) => one.email.toLowerCase() === address?.toLowerCase());
  return identity === undefined ? {} : { identityId: identity.id };
}

const QUOTE_START = /<blockquote\b[^>]*\btype="cite"/i;

/**
 * A draft of the server that this phone did not write, or no longer has. What
 * comes before the quotation can be edited; the quotation stays as it is.
 */
export function resume(email: Email, beginning: Beginning, words: QuoteWords): Started {
  const { html, plain: body } = contentOf(email);
  const original = html === undefined ? undefined : originalOf(email, { ...words, cut: "" });
  const at = original === undefined ? -1 : original.html.search(QUOTE_START);
  const top = original === undefined ? undefined : fromHtml(at < 0 ? original.html : original.html.slice(0, at));
  const quoteHtml = original === undefined || at < 0 ? undefined : fromTree(original.html.slice(at));
  const { signature: _signature, ...fresh } = blank(beginning);
  return {
    draft: {
      ...fresh,
      ...identityFor({ ...email, to: [], cc: [] }, beginning),
      intent: "draft",
      to: people(wireToChips(email.to)),
      cc: people(wireToChips(email.cc)),
      bcc: people(wireToChips(email.bcc)),
      subject: email.subject ?? "",
      body: top?.rich ?? plain([body.text, body.quoted].filter((part) => part !== undefined).join("\n")),
      ...(top?.simplified === true ? { simplified: true } : {}),
      ...(quoteHtml === undefined ? {} : { quoted: true }),
      ...(email.inReplyTo == null ? {} : { inReplyTo: email.inReplyTo }),
      ...(email.references == null ? {} : { references: email.references }),
      files: (email.attachments ?? []).flatMap((part) => fileOf(part, beginning.newId(), shownIn(part, original?.cids ?? new Set()))),
      saved: { emailId: email.id, messageId: messageIdOf(email), ours: false, edits: 0 },
    },
    quote: quoteHtml === undefined ? undefined : { html: quoteHtml, text: quoteText(fromHtml(quoteHtml).rich.text) },
  };
}

/** The end of a document, with the tags that only closed what came before it taken off. */
const fromTree = (html: string): string => sanitizeForSending(html, () => true).html;
