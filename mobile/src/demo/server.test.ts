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
