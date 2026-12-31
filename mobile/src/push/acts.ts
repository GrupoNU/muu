import { fetchMessageDetail } from "@muu/core/mail/api";
import type { Email } from "@muu/core/mail/types";

import { answer, newMessage } from "../compose/quote";
import { plain } from "../compose/richText";
import { MOST_QUOTED, quoteWords, signatureFor } from "../compose/useOpening";
import { newName } from "../device/random";
import type { Translator } from "../i18n/useStrings";
import type { PhoneMail } from "../mail/phoneMail";
import { accountKey, type Account, type AccountRef } from "../state/accounts";
import type { Act, ActEmail, NativeNotices } from "./native";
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

  constructor(private readonly doing: Doing) {}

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
      if (!(await this.write(act, account))) {
        await this.gone(act);
        await native.say(text, isLate(act) ? "late" : "failed").catch(() => undefined);
        return true;
      }
    }
    // It is on this phone, or it is told that it is not and the box keeps it.
    await writing.flush(({ id }) => id === act.id);
    if (writing.getState().unstored.has(act.id)) return false;
    await this.gone(act);
    await this.follow(act, text);
    return true;
  }

  private gone(act: Act): Promise<void> {
    return this.doing.native.actDone(act.id);
  }

  /** The draft, on its way. False: there is nothing to answer, nobody to answer to, or it is late, and what was typed is a draft. */
  private async write(act: Act, account: Account): Promise<boolean> {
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
    const late = isLate(act);
    // With one change made, or it would be an empty draft that nobody touched. One that is late is told on the list until somebody opens it.
    await writing.begin({ ...draft, body: plain(act.text ?? ""), edits: 1, ...(late ? { cameBack: true } : {}) }, quote);
    const isSent = isIt && !late && !account.readOnly && writing.send(act.id, { seed: act.id, until: act.at + LATE_MS }) === undefined;
    if (!isSent) writing.leave(act.id);
    return isSent;
  }

  /** Says on the notice how it goes, for as long as somebody waits. */
  private async follow({ id }: Act, text: string): Promise<void> {
    const { mail, native } = this.doing;
    const { writing } = mail;
    const stage = (): string | undefined => writing.find(id)?.sending?.stage;
    const isOver = (): boolean => {
      const draft = writing.find(id);
      // The server has it from here on, and only waits for the time to undo.
      return draft?.sending === undefined || ["submitted", "gone", "refused"].includes(draft.sending.stage);
    };
    const isKnown = await this.until(isOver, writing.subscribe);
    const how = !isKnown ? "waiting" : writing.find(id) === undefined || stage() === "submitted" || stage() === "gone" ? "sent" : "failed";
    await native.say(text, how).catch(() => undefined);
  }

  private until(is: () => boolean, subscribe = this.doing.mail.store.subscribe): Promise<boolean> {
    return until(is, subscribe, this.doing.patienceMs ?? PATIENCE_MS);
  }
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
