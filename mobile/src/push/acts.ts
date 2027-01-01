import { fetchMessageDetail } from "@muu/core/mail/api";
import type { Email } from "@muu/core/mail/types";

import { allRecipients, type LocalDraft } from "../compose/draft";
import { answer, newMessage } from "../compose/quote";
import { plain } from "../compose/richText";
import { quoteWords, signatureFor } from "../compose/useOpening";
import { newName } from "../device/random";
import type { Translator } from "../i18n/useStrings";
import type { PhoneMail } from "../mail/phoneMail";
import { accountKey, type Account, type AccountRef } from "../state/accounts";
import { MOST_QUOTED } from "../state/reading";
import type { Act, ActEmail, NativeNotices, Outcome } from "./native";
import { until } from "./until";

export interface Doing {
  readonly mail: PhoneMail;
  readonly native: Pick<NativeNotices, "acts" | "actDone" | "say">;
  readonly strings: () => Translator;
  /** How long to wait for a server to open the account, and for an answer to leave. */
  readonly patienceMs?: number;
}

export const PATIENCE_MS = 15_000;

/** An answer that waited longer than this may not be what the person would say now. */
export const LATE_MS = 12 * 60 * 60_000;

/** What was done from notices, one after another, by the only one who does it. */
export class NoticeActs {
  private running: Promise<boolean> | undefined;
  private isAsked = false;

  /** The one that is being written: until it is on its way, or not, nobody can say how it goes. */
  private writingNow: string | undefined;
  /** Those of this process that could not even be sent. */
  private readonly failed = new Set<string>();
  /** One after another, or the notice could end with what was said before. */
  private saying: Promise<void> = Promise.resolve();

  constructor(private readonly doing: Doing) {
    const { writing } = doing.mail;
    writing.subscribe(() => {
      for (const draft of writing.getState().drafts.values()) {
        if (draft.notice === undefined || draft.id === this.writingNow) continue;
        const how = this.outcomeOf(draft);
        if (how === undefined || how === draft.notice.told) continue;
        void this.settle();
        return;
      }
    });
  }

  /**
   * Does what waits in the box. True when nothing is left there.
   *
   * An act leaves the box when what it asks for is on this phone's disk, in the same places as
   * what is done on the screens: `own.db` for the mail, the drafts for an answer. Closed between
   * the two, the app takes it again, and then:
   *
   * - what says how a message has to end up says the same again, about the same message;
   * - an answer has the same draft and the same Message-ID, so the draft is found here, or the
   *   message is found on the server, that takes one submission for each Message-ID.
   */
  run(): Promise<boolean> {
    this.isAsked = true;
    this.running ??= this.runAll().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async runAll(): Promise<boolean> {
    let isDone = true;
    while (this.isAsked) {
      this.isAsked = false;
      isDone = true;
      for (const text of await this.doing.native.acts()) {
        const act = JSON.parse(text) as Act;
        isDone = (await this.one(act, text).catch(() => false)) && isDone;
      }
    }
    return isDone;
  }

  /** True when it left the box. */
  private async one(act: Act, text: string): Promise<boolean> {
    const { mail, native } = this.doing;
    if (mail.isBorrowed) return false;
    const ref = refOf(mail, act);
    // Its account left: nobody is to do it.
    if (ref === undefined) return native.actDone(act.id).then(() => true);
    if (act.verb === "reply") return this.reply(act, text, ref);
    const key = accountKey(ref);
    if (!(await this.until(() => mail.store.account(key) !== undefined && mail.store.mailboxes(key).length > 0))) return false;
    const isStored = await mail.store.actFromNotice(key, { kind: act.verb === "read" ? "markRead" : act.verb }, act.emails.map(emailOf));
    if (!isStored) await native.say(text, "failed").catch(() => undefined);
    await native.actDone(act.id);
    return true;
  }

  private async reply(act: Act, text: string, ref: AccountRef): Promise<boolean> {
    const { mail, native } = this.doing;
    const { store, writing } = mail;
    await mail.write();
    if (writing.find(act.id) === undefined) {
      if (!(await this.until(() => store.reach(ref) !== undefined))) {
        // One that is late will not be sent, whenever that is.
        if (!isLate(act)) await native.say(text, "waiting").catch(() => undefined);
        return false;
      }
      const account = store.account(accountKey(ref));
      if (account === undefined) return false;
      this.writingNow = act.id;
      try {
        await this.write(act, account);
      } finally {
        this.writingNow = undefined;
      }
    }
    // It is on this phone, or it is told that it is not and the box keeps it.
    await writing.flush(({ id }) => id === act.id);
    if (writing.getState().unstored.has(act.id)) return false;
    await native.actDone(act.id);
    await this.settle();
    if (!(await this.until(() => !this.isOnItsWay(act.id), writing.subscribe))) await this.settle(act.id);
    await this.settled();
    return true;
  }

  /** The draft, and on its way if it may leave. If it may not, what was typed is there for the person. */
  private async write(act: Act, account: Account): Promise<void> {
    const { mail, strings } = this.doing;
    const { store, writing, signIns } = mail;
    const client = store.client(account.key);
    const last = act.emails.at(-1);
    if (client === undefined || last === undefined) throw new Error("the account cannot be asked");
    const { email } = await fetchMessageDetail(client, account.ref.accountId, last.id, { maxBodyValueBytes: MOST_QUOTED });
    const isIt = email !== undefined && secondOf(email.receivedAt) === secondOf(last.receivedAt ?? email.receivedAt);
    const beginning = {
      account: account.ref,
      id: act.id,
      now: Date.now(),
      newId: newName,
      identities: store.getState().mail[account.key]?.identities ?? [],
      ownAddresses: account.ownAddresses,
      signature: signIns.drafts === undefined ? undefined : await signatureFor(store, signIns.drafts, account, "reply"),
    };
    const { draft, quote } = isIt ? answer(email, false, beginning, quoteWords(strings())) : newMessage(beginning);
    // Until somebody opens it, the list tells one of these too.
    const cameBack = isLate(act) ? "late" : isIt && !goesToSender(draft, email) ? "check" : undefined;
    // Without what was typed, that is in the draft, nor who wrote.
    const emails = act.emails.map(({ id, threadId, mailboxIds, receivedAt }) => ({ id, threadId, mailboxIds, receivedAt }));
    const notice = { act: JSON.stringify({ ...act, text: undefined, emails }) };
    // With one change made, or it would be an empty draft that nobody touched.
    await writing.begin({ ...draft, body: plain(act.text ?? ""), edits: 1, notice, ...(cameBack === undefined ? {} : { cameBack }) }, quote);
    const isSent = isIt && cameBack === undefined && !account.readOnly && writing.send(act.id, { seed: act.id, until: act.at + LATE_MS }) === undefined;
    if (isSent) return;
    // Nothing else says why: there is nothing to answer, or nobody to answer to.
    if (cameBack === undefined) this.failed.add(act.id);
    writing.leave(act.id);
  }

  private isOnItsWay(id: string): boolean {
    const draft = this.doing.mail.writing.find(id);
    return draft !== undefined && this.outcomeOf(draft) === undefined;
  }

  /** Undefined while nobody knows. Once the server has it, it only waits for the time to undo. */
  private outcomeOf({ id, sending, cameBack, discarded, notice }: LocalDraft): Outcome | undefined {
    if (discarded === true) return "over";
    switch (sending?.stage) {
      case undefined:
        if (cameBack !== undefined) return cameBack === true ? "failed" : cameBack;
        return this.failed.has(id) || notice?.told === "failed" ? "failed" : "over";
      case "refused":
        return "failed";
      case "submitted":
      case "gone":
        return "sent";
      default:
        return undefined;
    }
  }

  /**
   * Says on the notices how the answers written there went, whenever it is known: one may leave
   * hours later, from the line of the app. Once each, also after the app is closed. `slow`: one
   * that somebody waits for, and that is not known yet.
   */
  private settle(slow?: string): Promise<void> {
    const { writing } = this.doing.mail;
    const work = async (): Promise<void> => {
      for (const draft of [...writing.getState().drafts.values()]) {
        const { id, notice } = writing.find(draft.id) ?? {};
        if (id === undefined || notice === undefined || id === this.writingNow) continue;
        const now = writing.find(id);
        const how = (now === undefined ? undefined : this.outcomeOf(now)) ?? (id === slow ? "waiting" : undefined);
        if (how === undefined || how === notice.told) continue;
        await this.doing.native.say(notice.act, how).catch(() => undefined);
        await writing.told(id, how === "sent" || how === "over" ? undefined : how);
      }
    };
    this.saying = this.saying.then(work, work);
    return this.saying;
  }

  /** Everything that is known was said. */
  settled(): Promise<void> {
    return this.saying;
  }

  private until(is: () => boolean, subscribe = this.doing.mail.store.subscribe): Promise<boolean> {
    return until(is, subscribe, this.doing.patienceMs ?? PATIENCE_MS);
  }
}

/**
 * Whoever answers from a notice saw who wrote, and nothing else. What goes to another address, or
 * to more people, as with a Reply-To or in answer to a message of one's own, is for them to see first.
 */
function goesToSender(draft: LocalDraft, { from }: Email): boolean {
  const [to, ...others] = allRecipients(draft);
  const sender = from?.length === 1 ? from[0]?.email : undefined;
  return others.length === 0 && sender !== undefined && to?.email.trim().toLowerCase() === sender.trim().toLowerCase();
}

/** Also with a clock that went back: nobody knows then how long it waited. */
const isLate = ({ at }: Act): boolean => Math.abs(Date.now() - at) > LATE_MS;

/** The account of an act, if it is on this phone and its session is good. */
export function refOf({ signIns }: Pick<PhoneMail, "signIns">, { signIn, account }: Pick<Act, "signIn" | "account">): AccountRef | undefined {
  const item = signIns.find(signIn);
  return item === undefined || item.ended !== undefined ? undefined : { server: item.server.issuer, signInId: signIn, accountId: account };
}

/** As the server told it. What it did not say, such as whether it is read, is not made up. */
const emailOf = ({ id, threadId, mailboxIds, receivedAt }: ActEmail): Email =>
  ({ id, threadId, mailboxIds: Object.fromEntries(mailboxIds.map((folder) => [folder, true])), ...(receivedAt === undefined ? {} : { receivedAt }) });

/** An id that a server gave again after a restore names another message, of another time. */
const secondOf = (date: string | undefined): number => Math.floor(Date.parse(date ?? "") / 1000);
