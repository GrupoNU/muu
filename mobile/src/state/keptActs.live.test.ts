import { ApiError } from "@muu/core/api/errors";
import { JmapClient } from "@muu/core/api/jmap";
import { fetchEmailsByIds, fetchMailboxes } from "@muu/core/mail/api";
import type { Email, Mailbox } from "@muu/core/mail/types";
import { wishesFor, type Verb } from "@muu/core/mail/wishes";

import { randomOf } from "../test/mailServer";
import { keyOf, ActingPhone, turn } from "../test/actingPhone";
import { plainHttp } from "../test/plainHttp";
import type { Row } from "./rows";
import type { MailSource } from "./source";

/**
 * What is done on the phone against the server's own methods and a real PostgreSQL, while others
 * write, answers are lost, the epoch changes and the app is closed. MUU_ACTS_SERVER is where
 * TestServeAPhone (internal/jmap/mail/serve_phone_test.go) listens. There is no Dovecot behind it.
 */
const { MUU_ACTS_SERVER: BASE = "", MUU_ACTS_TURNS = "12" } = process.env;

(BASE === "" ? it.skip : it)("a real server gets what was done on the phone, once and in order", async () => {
  const random = randomOf(7);
  let mode: "fine" | "offline" | "lossy" = "fine";
  const client = new JmapClient(undefined, {
    baseUrl: BASE,
    fetchImpl: async (input, init) => {
      const how = mode === "lossy" ? random(3) : mode === "offline" ? 0 : 2;
      if (how === 0) throw new TypeError("offline");
      const answer = await plainHttp(input, init);
      if (how === 1) throw new TypeError("lost");
      return answer;
    },
  });
  const tell = (path: string): Promise<unknown> => plainHttp(`${BASE}${path}`, { method: "POST" });
  const [accountId = ""] = Object.keys((await client.fetchSession()).accounts);
  const phone = new ActingPhone(["ana"], accountId);
  phone.tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  let mailboxes: readonly Mailbox[] = [];
  let source!: MailSource;
  const begin = async (): Promise<void> => {
    await phone.start();
    source = phone.keepOver("ana", client, () => ({ mailboxes: [], snoozed: undefined, snoozedName: undefined, hours: {}, muted: [] }));
  };
  const equal = async (): Promise<void> => {
    mode = "fine";
    phone.mails.networkChanged();
    await phone.equal("ana");
    // With days between turns, a look at everything is never refused.
    while ((await source.heed?.()) !== true) await phone.pass(3_600_000);
    await phone.equal("ana");
    mailboxes = await fetchMailboxes(client, accountId);
  };
  const list = async (mailboxId: string): Promise<readonly Row[]> => {
    const rows = new Map<string, Row>();
    let after: Parameters<MailSource["page"]>[1];
    for (;;) {
      const page = await source.page({ kind: "mailbox", mailboxId }, after, 40);
      for (const row of page.rows) rows.set(row.key, row);
      const row = page.rows.at(-1);
      if (!page.more || row === undefined) return [...rows.values()];
      after = { row, position: page.position };
    }
  };
  const act = async (all: readonly Mailbox[]): Promise<ReadonlyMap<string, Email>> => {
    const rows = await list(all[random(all.length)]!.id);
    const row = rows[random(rows.length || 1)];
    if (row === undefined) return new Map();
    const shown = Object.keys(row.latest.mailboxIds ?? {})[0];
    const verbs: readonly Verb[] = [{ kind: "archive" }, { kind: "delete" }, { kind: "markRead" }, { kind: "markUnread" }, { kind: "star" }, { kind: "unstar" }, { kind: "move", to: all[random(all.length)]!.id }, { kind: "label", set: { $label1: true } }];
    const wishes = wishesFor(verbs[random(verbs.length)]!, row, { mailboxes: all, shown }).filter(({ kind }) => kind !== "erase");
    if (wishes.length === 0) return new Map();
    const { settled } = source.act(wishes, row.messages);
    expect((await settled).refused).toEqual([]);
    return new Map((await source.painted!(row.messages)).map((email) => [email.id, email]));
  };
  const textOf = ({ mailboxIds, keywords }: Pick<Email, "mailboxIds" | "keywords">): string => JSON.stringify([Object.keys(mailboxIds ?? {}).sort(), Object.keys(keywords ?? {}).filter((keyword) => keywords?.[keyword] === true).sort()]);

  /** As many at a time as the server lets ask for. */
  const fetchAll = async (ids: readonly string[]): Promise<readonly Email[]> => {
    const found: Email[] = [];
    for (let at = 0; at < ids.length; at += 400) found.push(...(await fetchEmailsByIds(client, accountId, ids.slice(at, at + 400))));
    return found;
  };

  await begin();
  await equal();
  for (let round = 1; round <= Number(MUU_ACTS_TURNS); round += 1) {
    // With the others: at the end the screen has what the server has, whoever was last.
    const writing = tell(`/write?seed=${round + 500}&steps=12`);
    let isWriting = true;
    void writing.then(() => (isWriting = false));
    mode = "lossy";
    if (round % 4 === 0) await tell("/renew");
    while (isWriting) {
      const { folders } = (phone.mails as unknown as { all: ReadonlyMap<string, { sync: { folders: readonly Mailbox[] } }> }).all.get(keyOf("ana"))!.sync;
      await act(folders.length > 0 ? folders : mailboxes).catch((error: unknown) => {
        // The page was asked for to the server, and its answer was lost.
        if (!(error instanceof ApiError) && !(error instanceof TypeError)) throw error;
      });
      await turn();
    }
    await equal();

    // Alone: exactly what the person did, although the app was closed with everything waiting.
    mode = "offline";
    const reports = phone.reports.length;
    const wanted = new Map<string, Email>();
    for (let n = 0; n < 8; n += 1) for (const [id, email] of await act(mailboxes)) wanted.set(id, email);
    await phone.close();
    await begin();
    if (round % 3 === 0) await tell("/renew");
    await equal();
    const now = new Map((await fetchAll([...wanted.keys()])).map((email) => [email.id, email]));
    expect([...wanted].map(([id, email]) => [id, textOf(email)])).toEqual([...wanted.keys()].map((id) => [id, textOf(now.get(id) ?? {})]));
    expect(phone.reports).toHaveLength(reports);

    let count = 0;
    for (const { id, totalEmails } of mailboxes) {
      const here = (await list(id)).flatMap(({ messages }) => messages.filter(({ mailboxIds }) => mailboxIds?.[id] === true));
      const there = new Map((await fetchAll(here.map((email) => email.id))).map((email) => [email.id, textOf(email)]));
      expect(here.map((email) => [email.id, textOf(email)])).toEqual(here.map((email) => [email.id, there.get(email.id)]));
      expect(new Set(here.map((email) => email.id)).size).toBe(totalEmails);
      count += here.length;
    }
    process.stdout.write(`turn ${round}: ${wanted.size} acted on alone, ${count} messages, ${phone.reports.length} reports\n`);
    phone.now += 2 * 86_400_000;
  }
  await phone.close();
  await tell("/done");
}, 1_800_000);
