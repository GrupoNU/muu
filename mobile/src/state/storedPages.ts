import { apiErrorFromThrown } from "@muu/core/api/errors";
import type { Mailbox } from "@muu/core/mail/types";

import { secondOf, type Conversation, type MailRows, type Over, type Walk } from "../store/mail";
import type { MailSync } from "../store/sync";
import type { AccountKey } from "./accounts";
import { makeRow, type Row } from "./rows";
import type { Page } from "./source";
import { byRole, hiddenMailboxes, type View } from "./view";

export type { Page };
type After = { readonly row: Row | undefined; readonly position: number } | undefined;
type AfterRow = { readonly row: Row; readonly position: number } | undefined;

export interface Pages {
  page(view: View, after: After, count: number): Promise<Page>;
}

export interface StoredPagesOptions {
  readonly account: AccountKey;
  readonly network: Pages;
  /** Rejects while the copy cannot be used: then this is the network and nothing else. */
  readonly copy: () => Promise<MailRows>;
  /** How much of a walk is on the phone, as {@link MailSync} says it. */
  readonly covered: MailSync["covered"];
  /** Resolves when `covered` can answer for what is on the disk, without waiting for any server. */
  readonly ready?: () => Promise<void>;
  readonly mailboxes: () => readonly Mailbox[];
  /** What was done here, to paint over what is read from now on. `copy`: it knows by which ids. */
  readonly over?: (copy?: MailRows) => Promise<Over>;
  /** The conversation as the view shows it. */
  readonly shown?: (view: View, row: Row) => Row | undefined;
}

/**
 * Asked again to the server where the phone's list ends: it may have fewer than the phone
 * above that place, and counts from the top. Whoever shows them passes over what it has.
 */
const SEAM = 10;
/** Pages of the server in a row where nothing is left to show. */
const EMPTY_PAGES = 5;

/**
 * The list of one account, from its copy on the phone, and from its server past what is kept
 * (docs/specs/L2-mobile-store.md §4.3, §12.1).
 *
 * It only reads. The rounds of the store are the only ones that write there: a page asked for
 * before a round, and written after it, would bring back what the round took away (sync.ts).
 */
export class StoredPages implements Pages {
  constructor(private readonly options: StoredPagesOptions) {}

  async page(view: View, asked: After, count: number): Promise<Page> {
    // With no row yet, everything that the server gave so far was hidden: on the phone it begins at the top.
    const after: AfterRow = asked?.row === undefined ? undefined : { row: asked.row, position: asked.position };
    const { network, covered, ready } = this.options;
    await ready?.();
    const walk = walkOf(view, this.options.mailboxes());
    let from = walk === undefined ? undefined : covered(walk);
    const last = after === undefined ? undefined : second(after.row);
    const isSeam = last !== undefined && from !== undefined && last >= (from ?? 0);
    // From the top, or going on where the phone still has everything.
    if (from !== undefined && (last === undefined || isSeam)) {
      const stored = await this.stored(view, after, count).catch(() => undefined);
      // It may have changed while it was read: what counts is what is said to be here now, and before.
      const now = walk === undefined ? undefined : covered(walk);
      from = now === undefined || from === undefined ? undefined : now === null ? from : Math.max(now, from ?? now);
      if (stored !== undefined && from === null) return stored;
      // Under that second the phone has some and not all. A page that ends there is shorter.
      const whole = from === undefined ? [] : (stored?.rows.filter((row) => second(row) >= (from ?? 0)) ?? []);
      if (stored?.more === true && whole.length === stored.rows.length) return stored;
      if (whole.length > 0) return { rows: whole, position: (after?.position ?? 0) + whole.length, more: true };
    }
    // The page before may have been of the phone although it does not say that it has everything:
    // nobody answered. It counted what the phone has, and its server may have less.
    const isJoined = isSeam || this.options.over !== undefined;
    try {
      let page = await this.painted(view, after, isJoined && after !== undefined ? await this.seam(view, after, count) : await network.page(view, asked, count));
      // All of it was put away here. A list cannot be scrolled when it has nothing.
      for (let tries = 1; page.rows.length === 0 && page.more && tries < EMPTY_PAGES; tries += 1) {
        page = await this.painted(view, after, await network.page(view, { row: after?.row, position: page.position }, count));
      }
      return page;
    } catch (thrown) {
      const { kind } = apiErrorFromThrown(thrown);
      // An answer that says no is an answer: a session that ended shows no mail.
      if (kind !== "network" && kind !== "server-error" && kind !== "rate-limited") throw thrown;
      const stored = await this.stored(view, after, count).catch(() => undefined);
      if (stored === undefined || (stored.rows.length === 0 && after === undefined)) throw thrown;
      return stored;
    }
  }

  /**
   * The first page of the server under the ones of the phone. It begins at the last row of the
   * phone or above it: another device may have taken many away, and nobody told the phone yet.
   */
  private async seam(view: View, after: NonNullable<AfterRow>, count: number): Promise<Page> {
    for (let again = SEAM; ; again *= 4) {
      const position = Math.max(after.position - again, 0);
      const page = await this.options.network.page(view, { ...after, position }, count + after.position - position);
      const [first] = page.rows;
      // An empty one is of a list that ends above.
      const joins = page.rows.some(({ key }) => key === after.row.key) || (first !== undefined && second(first) > second(after.row));
      if (joins || position === 0) return page;
    }
  }

  /**
   * Its server does not have everything that was done here: something may have left this list, or
   * have come into it. The copy knows that, and if a message is called by another id now.
   */
  private async painted(view: View, after: AfterRow, page: Page): Promise<Page> {
    const { account, over, shown } = this.options;
    if (over === undefined) return page;
    const copy = await this.options.copy().catch(() => undefined);
    const here = await over(copy);
    if (here.ids.length === 0) return page;
    const rows = page.rows.flatMap((row) => {
      const messages = row.messages.map((email) => here.paint(email));
      if (messages.every((email, n) => email === row.messages[n])) return row;
      const now = { ...row, messages, latest: messages.find(({ id }) => id === row.latest.id) ?? row.latest };
      return (shown === undefined ? now : shown(view, now)) ?? [];
    });
    const walk = walkOf(view, this.options.mailboxes());
    const brought = walk === undefined ? [] : ((await copy?.brought(walk, here).catch(() => undefined)) ?? []);
    if (brought.length === 0) return { ...page, rows };
    const known = new Set([...page.rows, ...rows].map(({ key }) => key));
    // What goes above or below this page is in another one.
    const top = after === undefined ? Infinity : second(after.row);
    const lowest = page.rows.at(-1);
    const bottom = !page.more ? -Infinity : lowest === undefined ? Infinity : second(lowest);
    const come = brought.flatMap(({ latest, messages }) => {
      const row = makeRow(account, latest, messages);
      if (known.has(row.key) || second(row) > top || second(row) < bottom) return [];
      return (shown === undefined ? row : shown(view, row)) ?? [];
    });
    return { ...page, rows: [...rows, ...come].sort((a, b) => second(b) - second(a)) };
  }

  /** What there is on the phone, at once. Undefined for a view that it cannot answer. */
  async stored(view: View, after: AfterRow, count: number): Promise<Page | undefined> {
    const walk = walkOf(view, this.options.mailboxes());
    if (walk === undefined) return undefined;
    const copy = await this.options.copy();
    const { account, shown } = this.options;
    // Before reading: what is forgotten meanwhile is in what is read.
    const over = await this.options.over?.(copy);
    const rowOf = ({ latest, messages }: Conversation): Row | undefined => {
      const row = makeRow(account, latest, messages);
      return shown === undefined ? row : shown(view, row);
    };
    let below: Parameters<MailRows["pageOver"]>[1] = after?.row.latest;
    let position = after?.position ?? 0;
    for (;;) {
      const { conversations, read, next } = await copy.pageOver(walk, below, count, over);
      const rows = conversations.map(rowOf).filter((row) => row !== undefined);
      position += read;
      const more = read === count;
      // Whoever asks goes on from the last row it has, and with none it would get the same ones for ever.
      if (rows.length > 0 || !more) return { rows, position, more };
      below = next;
    }
  }
}

const second = ({ latest }: Row): number => secondOf(latest.receivedAt);

/** How the store walks a view. Undefined: it cannot, as with a search for now. */
export function walkOf(view: View, mailboxes: readonly Mailbox[]): Walk | undefined {
  const inbox = byRole(mailboxes, "inbox")?.id;
  const hidden = [...hiddenMailboxes(view, mailboxes)];
  switch (view.kind) {
    case "inbox":
    case "allInboxes":
      return inbox === undefined ? undefined : { kind: "folder", mailboxId: inbox };
    case "mailbox":
      return { kind: "folder", mailboxId: view.mailboxId };
    case "starred":
      return inbox === undefined ? undefined : { kind: "keyword", keyword: "$flagged", mailboxId: inbox, hidden };
    case "label":
      return { kind: "keyword", keyword: view.keyword, hidden };
    case "allMail":
      return { kind: "all", hidden };
    case "search":
      return undefined;
  }
}
