import { cancelSubmissionOf, fetchPending } from "@muu/core/mail/delivery";
import { formatFullDate } from "@muu/core/mail/format";
import { resolveSignature } from "@muu/core/mail/prefs";
import type { ComposeIntent } from "@muu/core/mail/quoting";
import type { Email } from "@muu/core/mail/types";
import { useCallback, useEffect, useRef, useState } from "react";

import { newName } from "../device/random";
import { useStrings, type Translator } from "../i18n/useStrings";
import { useDraftFiles, useMailStore, useWriting } from "../mail/MailProvider";
import { until } from "../push/until";
import { sanitizeForSending } from "../reader/html/sanitize";
import { contentOf } from "../reader/content";
import type { Account, AccountKey } from "../state/accounts";
import { identitiesOf, type MailStore } from "../state/mailStore";
import { NotWholeError } from "../state/reading";
import { isSettled, PATIENCE_MS, writers } from "./Arriving";
import { arrivals } from "./phoneArrivals";
import { signatureOf, type SignatureText } from "./draft";
import type { DraftFolder } from "./draftFiles";
import { answer, forward, newMessage, resume, type Beginning, type QuoteWords } from "./quote";
import type { Writing } from "./writing";

export interface OpeningParams {
  readonly account?: string | undefined;
  /** The message it answers, passes on, or goes on with. */
  readonly email?: string | undefined;
  readonly intent?: ComposeIntent | undefined;
  /** A draft of this phone, by its name here. */
  readonly draft?: string | undefined;
  /** Something that came from outside, by its name (arrivals.ts). */
  readonly arrival?: string | undefined;
}

export type Opening =
  | { readonly status: "loading" | "failed" | "tooLong" | "readOnly" }
  /** Its server does not answer, and what the phone has would be cut, or go to who knows whom. */
  | { readonly status: "notWhole" }
  /** It has a date, and leaves by itself. Changing it without cancelling that would send both. */
  | { readonly status: "scheduled"; readonly sendAt: string; readonly submissionId: string }
  /** It came from outside, and more than one could write it. */
  | { readonly status: "choose"; readonly accounts: readonly Account[] }
  | { readonly status: "ready"; readonly id: string };

export const quoteWords = ({ t, format, region }: Translator): QuoteWords => ({
  wrote: (date, sender) => format("compose.attributionLine", date, sender),
  forwarded: t("compose.forwardedHeader"),
  from: t("compose.forwardedFrom"),
  date: t("compose.forwardedDate"),
  subject: t("compose.forwardedSubject"),
  to: t("compose.forwardedTo"),
  cc: t("compose.cc"),
  formatDate: (date) => formatFullDate(date, region),
  cut: t("phone.write.cut"),
});

/** The one of this phone when the person set one, or else the account's, as on the web. */
export async function signatureFor(
  store: MailStore,
  files: DraftFolder,
  { key, ref }: Account,
  intent: ComposeIntent,
): Promise<SignatureText | undefined> {
  const own = (await files.settings(ref.signInId)).signatures[ref.accountId];
  if (own !== undefined) return signatureOf(own);
  const mail = store.getState().mail[key];
  const [identity] = identitiesOf(mail);
  const named = mail === undefined ? undefined : resolveSignature(mail.signatures, intent === "new" ? "new" : "reply");
  const { text, html } = named ?? { text: identity?.textSignature ?? "", html: identity?.htmlSignature ?? "" };
  // It is the person's own, and it goes out with the message: cleaned like the rest.
  return signatureOf(text, html.includes("<") ? sanitizeForSending(html, () => false).html : html);
}

async function open(
  { account: key, email: emailId, intent = "new", arrival }: OpeningParams,
  store: MailStore,
  writing: Writing,
  files: DraftFolder,
  strings: Translator,
): Promise<Opening> {
  if (arrival !== undefined && key === undefined) {
    // The app may have been left and be coming back: its accounts open again, and this is faster.
    await until(() => store.getState().accounts.length > 0 && isSettled(store.getState()), store.subscribe, PATIENCE_MS);
    const able = writers(store, store.getState());
    if (able[0] === undefined) return { status: "failed" };
    if (able.length > 1) return { status: "choose", accounts: able };
    key = able[0].key;
  }
  const account = store.account((key as AccountKey | undefined) ?? store.getState().active);
  if (account === undefined) return { status: "failed" };
  if (account.readOnly) return { status: "readOnly" };
  const { accountId } = account.ref;
  const beginning: Beginning = {
    account: account.ref,
    id: arrival ?? newName(),
    now: Date.now(),
    newId: newName,
    identities: identitiesOf(store.getState().mail[account.key]),
    ownAddresses: account.ownAddresses,
    signature: await signatureFor(store, files, account, intent),
  };
  const words = quoteWords(strings);
  if (arrival !== undefined) {
    // It was left, or it is open already.
    if (arrivals.find(arrival) === undefined || writing.find(arrival) !== undefined) return { status: "failed" };
    await writing.begin(newMessage(beginning).draft);
    // Its words are in the draft when this returns. Its files come after.
    void arrivals.fill(arrival, writing, files);
    return { status: "ready", id: arrival };
  }
  if (emailId === undefined || intent === "new") {
    await writing.begin(newMessage(beginning).draft);
    return { status: "ready", id: beginning.id };
  }
  if (intent === "draft") {
    const client = store.client(account.key);
    if (client === undefined) return { status: "failed" };
    const waiting = (await fetchPending(client, accountId)).find((one) => one.emailId === emailId);
    if (waiting !== undefined) return { status: "scheduled", sendAt: waiting.sendAt, submissionId: waiting.id };
    const here = writing.ofEmail(account.key, emailId);
    if (here !== undefined) {
      writing.reopen(here.id);
      return { status: "ready", id: here.id };
    }
  }
  let email: Email | undefined;
  try {
    email = await store.reading(account.key)?.original(emailId);
  } catch (error) {
    // A draft says its own, as what it has there may be waiting for a date.
    if (error instanceof NotWholeError && intent !== "draft") return { status: "notWhole" };
    throw error;
  }
  if (email === undefined) return { status: "failed" };
  // Nobody knows which addresses it writes from, and it could leave from another one than it was written to.
  const { identities, lastIdentities } = store.getState().mail[account.key] ?? {};
  if (intent !== "draft" && identities === undefined && lastIdentities === undefined) return { status: "notWhole" };
  // Saving it would cut it.
  if (intent === "draft" && contentOf(email).truncated) return { status: "tooLong" };
  const { draft, quote } =
    intent === "draft"
      ? resume(email, beginning, words)
      : intent === "forward"
        ? forward(email, beginning, words)
        : answer(email, intent === "replyAll", beginning, words);
  await writing.begin(draft, quote);
  return { status: "ready", id: draft.id };
}

/** From what the screen was opened with to the draft it edits. */
export function useOpening(params: OpeningParams): {
  readonly opening: Opening;
  readonly again: () => void;
  /** Cancels the date of a scheduled one, and opens it. */
  readonly callBack: () => void;
  /** Who writes what came from outside. */
  readonly choose: (account: AccountKey) => void;
} {
  const store = useMailStore();
  const writing = useWriting();
  const files = useDraftFiles();
  const strings = useStrings();
  const [opening, setOpening] = useState<Opening>({ status: "loading" });
  const [asked] = useState(params);
  const started = useRef(false);

  const start = useCallback(
    (before?: () => Promise<void>, account = asked.account) => {
      setOpening({ status: "loading" });
      if (asked.draft !== undefined) {
        writing.reopen(asked.draft);
        setOpening({ status: "ready", id: asked.draft });
        return;
      }
      (before?.() ?? Promise.resolve())
        .then(() => open({ ...asked, account }, store, writing, files, strings))
        .then(setOpening, () => {
          setOpening({ status: "failed" });
        });
    },
    [asked, store, writing, files, strings],
  );

  useEffect(() => {
    // Once: another draft each time the language or the store tells something new would be one too many.
    if (started.current) return;
    started.current = true;
    start();
  }, [start]);

  const callBack = (): void => {
    if (opening.status !== "scheduled") return;
    const { submissionId } = opening;
    const { email: emailId = "" } = asked;
    const account = store.account(asked.account as AccountKey | undefined);
    start(async () => {
      const client = account === undefined ? undefined : store.client(account.key);
      if (account === undefined || client === undefined) throw new Error("the account is not here");
      if (!(await cancelSubmissionOf(client, account.ref.accountId, submissionId, emailId))) throw new Error("it could not be cancelled");
    });
  };
  const choose = (account: AccountKey): void => {
    start(undefined, account);
  };
  return { opening, again: () => { start(); }, callBack, choose };
}
