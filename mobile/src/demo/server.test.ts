import { JmapClient } from "@muu/core/api/jmap";
import { fetchMailboxes, fetchMessageDetail, queryEmails } from "@muu/core/mail/api";
import { destroyMessages, moveMessages, setKeyword } from "@muu/core/mail/write";

import { demoServers } from "./data";
import { DemoServer } from "./server";

const start = async (): Promise<{ client: JmapClient; id: string }> => {
  const data = demoServers(Date.UTC(2026, 11, 23, 13, 24), 60)[0]!;
  const client = new JmapClient(
    { token: "demo" },
    { baseUrl: data.origin, fetchImpl: new DemoServer(data).fetch },
  );
  await client.fetchSession();
  return { client, id: "aurora" };
};

const inbox = { kind: "mailbox", mailboxId: "inbox" } as const;
const unreadIn = async (client: JmapClient, id: string, box: string): Promise<number | undefined> =>
  (await fetchMailboxes(client, id)).find((mailbox) => mailbox.id === box)?.unreadThreads;

describe("the demonstration server, through the real client", () => {
  it("gives files as large as it says they are", async () => {
    const { client, id } = await start();
    const { emails } = await queryEmails(client, id, inbox, { limit: 50 });
    const some = await Promise.all(emails.filter(({ hasAttachment }) => hasAttachment === true).map(async (email) => (await fetchMessageDetail(client, id, email.id)).email));
    const parts = some.flatMap((email) => email?.attachments ?? []);
    expect(parts.length).toBeGreaterThan(2);
    for (const { blobId, name, type, size } of parts) {
      expect((await (await client.download(id, blobId ?? "", name ?? "", type)).arrayBuffer()).byteLength).toBe(size);
    }
  });

  it("lists a page of conversations with their sizes", async () => {
    const { client, id } = await start();
    const page = await queryEmails(client, id, inbox, { limit: 3, collapseThreads: true });
    expect(page.emails.map((email) => email.subject)).toEqual([
      "Re: Planos de la casa Rivas",
      "Presupuesto de imprenta",
      "Re: Fotos de la obra",
    ]);
    expect(page.threads.map((thread) => thread.emailIds.length)).toEqual([3, 1, 3]);

    const next = await queryEmails(client, id, inbox, {
      limit: 3,
      position: 3,
      collapseThreads: true,
    });
    expect(next.emails[0]?.subject).toBe("Tu charla del viernes");
    expect(next.total).toBe(page.total);
  });

  it("opens a message with its text and its thread", async () => {
    const { client, id } = await start();
    const { email, thread } = await fetchMessageDetail(client, id, "aurora-3");
    expect(email?.bodyValues?.["1"]?.value).toContain("Hola Ana:");
    expect(thread?.emailIds).toEqual(["aurora-1", "aurora-2", "aurora-3"]);
  });

  it("moves, stars and marks as read, and the counters follow", async () => {
    const { client, id } = await start();
    expect(await unreadIn(client, id, "inbox")).toBe(3);
    await setKeyword(client, id, ["aurora-4"], "$seen", true);
    expect(await unreadIn(client, id, "inbox")).toBe(2);
    await moveMessages(client, id, ["aurora-8"], "archive");
    expect(await unreadIn(client, id, "inbox")).toBe(1);
    expect(await unreadIn(client, id, "archive")).toBe(1);
  });

  it("deletes into Trash first, and for good from there", async () => {
    const { client, id } = await start();
    const trash = { kind: "mailbox", mailboxId: "trash" } as const;
    await destroyMessages(client, id, ["aurora-9"]);
    expect((await queryEmails(client, id, trash)).ids).toEqual(["aurora-9"]);
    await destroyMessages(client, id, ["aurora-9"]);
    expect((await queryEmails(client, id, trash)).ids).toEqual([]);
    const again = await destroyMessages(client, id, ["aurora-9"]);
    expect(again.failed["aurora-9"]?.type).toBe("notFound");
  });

  it("searches without minding accents, and refuses what it cannot answer", async () => {
    const { client, id } = await start();
    const found = await queryEmails(client, id, { kind: "search", text: "lucia fachada" });
    expect(found.emails.map((email) => email.subject)).toEqual(["Materiales para la fachada"]);
    await expect(
      queryEmails(client, id, { kind: "query", filter: { minSize: 3 } }),
    ).rejects.toMatchObject({ methodError: { type: "unsupportedFilter" } });
  });

  it("says no as the real one does", async () => {
    const { client, id } = await start();
    const set = async (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
      (await client.call([[method, { accountId: id, ...args }, "s"]])).methodResponses[0]![1];
    // The folder is not there, and it is said as if the message were not.
    await set("Mailbox/set", { destroy: ["proveedores"] });
    expect(await set("Email/set", { update: { "aurora-4": { "mailboxIds/inbox": null, "mailboxIds/proveedores": true } } })).toMatchObject({
      notUpdated: { "aurora-4": { type: "notFound" } },
    });
    expect(await set("Mailbox/set", { destroy: ["inbox"] })).toMatchObject({ notDestroyed: { inbox: { type: "mailboxHasEmail" } } });
    expect(await set("Mute/set", { create: { m: { threadId: "nowhere" } } })).toMatchObject({ notCreated: { m: { type: "notFound" } } });
    for (const change of [{ autoAdvance: "sideways" }, { colour: "red" }]) {
      expect(await set("Prefs/set", { update: { singleton: change } })).toMatchObject({ notUpdated: { singleton: { type: "invalidProperties" } } });
    }
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const made = await set("Email/set", { create: { bare: { mailboxIds: { inbox: true }, messageId: [] } } });
    const { bare } = made.created as { bare: { id: string } };
    expect(await set("Snooze/set", { create: { s: { emailId: bare.id, until } } })).toMatchObject({ notCreated: { s: { type: "forbidden" } } });
  });

  it("answers only for its own address", async () => {
    const { client } = await start();
    const stranger = new JmapClient(
      { token: "demo" },
      { baseUrl: "https://elsewhere.example.com", fetchImpl: new DemoServer(demoServers(0, 0)[0]!).fetch },
    );
    await expect(stranger.fetchSession()).rejects.toMatchObject({ kind: "network" });
    expect(client.currentSession?.username).toBe("ana@aurora.example.com");
  });
});
