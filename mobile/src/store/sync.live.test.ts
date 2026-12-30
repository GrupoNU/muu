import { JmapClient } from "@muu/core/api/jmap";
import { fetchMailboxes } from "@muu/core/mail/api";
import type { Email } from "@muu/core/mail/types";
import { mkdtempSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDriver } from "../test/database";
import { openDatabase } from "./db";
import { MailRows, prepareMail } from "./mail";
import { MailSync } from "./sync";

/**
 * The rounds against the server's own code and a real PostgreSQL, while four writers write.
 * MUU_SYNC_SERVER is where TestServeAPhone (internal/jmap/mail/serve_phone_test.go) listens.
 */
const { MUU_SYNC_SERVER: BASE = "", MUU_SYNC_TURNS = "10" } = process.env;
const FIELDS = ["id", "blobId", "threadId", "mailboxIds", "keywords", "receivedAt", "subject", "from", "size", "hasAttachment"] as const;

(BASE === "" ? it.skip : it)("the copy is what a real server has, after writers, a renewal and an app that closes", async () => {
  const ask: typeof fetch = (input, init) =>
    new Promise((resolve, reject) => {
      const request = httpRequest(input as string, { method: init?.method ?? "GET", headers: init?.headers as Record<string, string> }, (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          resolve({ ok: response.statusCode === 200, status: response.statusCode, headers: new Headers(), json: () => Promise.resolve(JSON.parse(text)), text: () => Promise.resolve(text) } as unknown as Response);
        });
      });
      request.on("error", reject);
      request.end(init?.body as string | undefined);
    });
  const tell = (path: string): Promise<unknown> => ask(`${BASE}${path}`, { method: "POST" });
  const client = new JmapClient(undefined, { baseUrl: BASE, fetchImpl: ask });
  const [accountId = ""] = Object.keys((await client.fetchSession()).accounts);
  const folder = mkdtempSync(join(tmpdir(), "muu-live-"));
  const connection = await openDatabase(nodeDriver(), { folder, key: "ab".repeat(32), kind: "mail" });
  await prepareMail(connection);
  const rows = new MailRows(connection);
  // Days go by between turns, so that a look at everything is never refused.
  let days = 0;
  let requests = 0;
  const begin = (): MailSync => {
    const sync = new MailSync({
      accountId,
      copy: () => Promise.resolve(rows),
      now: () => Date.now() + days * 86_400_000,
      server: {
        call: (calls, signal) => {
          requests += 1;
          return client.call(calls, undefined, signal);
        },
        session: (signal) => client.fetchSession(signal),
      },
    });
    sync.setFront(true);
    return sync;
  };
  let sync = begin();
  for (let turn = 1; turn <= Number(MUU_SYNC_TURNS); turn += 1) {
    const writing = tell(`/write?seed=${turn}&steps=25`);
    let isWriting = true;
    void writing.then(() => (isWriting = false));
    if (turn % 4 === 0) await tell("/renew");
    while (isWriting) {
      await sync.hear();
      if (turn % 3 === 0) {
        sync.close();
        sync = begin();
      }
    }
    while (!((await sync.hear()) && sync.status.phase === "equal")) {
      if (sync.status.trouble !== undefined) throw new Error(sync.status.trouble);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const truth = new Map<string, string>();
    const pick = (email: Email): string => JSON.stringify(FIELDS.map((name) => (name === "keywords" ? Object.keys(email.keywords ?? {}).sort() : email[name])));
    const mailboxes = await fetchMailboxes(client, accountId);
    for (const { id } of mailboxes) {
      for (let position = 0; ; position += 200) {
        const { methodResponses } = await client.call([
          ["Email/query", { accountId, filter: { inMailbox: id }, sort: [{ property: "receivedAt", isAscending: false }], position, limit: 200 }, "q"],
          ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: FIELDS }, "g"],
        ]);
        const list = methodResponses[1]?.[1].list as Email[];
        for (const email of list) truth.set(email.id, pick(email));
        if (list.length < 200) break;
      }
    }
    const here = new Map((await Promise.all((await connection.all("SELECT DISTINCT thread FROM message")).map(({ thread }) => rows.conversation(String(thread))))).flat().map((email) => [email.id, pick(email)]));
    expect([...here].sort()).toEqual([...truth].sort());
    expect(await rows.mailboxes()).toEqual(expect.arrayContaining([...mailboxes]));
    process.stdout.write(`turn ${turn}: ${truth.size} messages, ${mailboxes.length} folders, ${requests} requests\n`);
    days += 2;
  }
  sync.close();
  await tell("/done");
}, 1_800_000);
