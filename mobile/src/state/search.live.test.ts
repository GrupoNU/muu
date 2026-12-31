/**
 * @jest-environment node
 *
 * Searching on a real Muu: that it answers every question the app asks, marks what it
 * found, and leaves out what has to be left out. What it needs, and when it is skipped:
 * src/test/live.ts.
 */
import { SignIns } from "../accounts/signIns";
import { markedOf, plain } from "../search/marks";
import { LivePhone, person, users } from "../test/live";
import type { Account } from "./accounts";
import { MailStore, markKey } from "./mailStore";

const RUN = `m10${Date.now().toString(36)}`;

(users.length < 1 ? describe.skip : describe)("searching on a real server", () => {
  jest.setTimeout(180_000);
  const phone = new LivePhone();
  const urls: string[] = [];
  const { fetchImpl } = phone;
  Object.assign(phone, {
    fetchImpl: ((input, init) => {
      urls.push(input as string);
      return fetchImpl(input, init);
    }) satisfies typeof fetch,
  });
  const signIns = new SignIns(phone);
  const store = new MailStore();
  let ana: Account;
  const folder = (role: string): string => store.mailboxes(ana.key).find((mailbox) => mailbox.role === role)?.id ?? "";
  const make = async (subject: string, text: string, box: string, keywords: Record<string, boolean> = {}): Promise<void> => {
    const { methodResponses } = await store.client(ana.key)!.call([
      [
        "Email/set",
        {
          accountId: ana.ref.accountId,
          create: {
            message: {
              mailboxIds: { [folder(box)]: true },
              keywords,
              from: [{ name: "Lucía Ferreyra", email: ana.address }],
              to: [{ name: null, email: ana.address }],
              subject: `${subject} ${RUN}`,
              textBody: [{ partId: "text", type: "text/plain" }],
              bodyValues: { text: { value: text } },
            },
          },
        },
        "c",
      ],
    ]);
    if (methodResponses[0]?.[1].notCreated != null) throw new Error(JSON.stringify(methodResponses));
  };
  const look = async (text: string): Promise<readonly string[]> => {
    await store.search(store.searchFor(text));
    const { list } = store.getState();
    if (list.status !== "ready") throw new Error(`${text}: ${list.error ?? list.status}, refused: ${String(list.refused)}`);
    return list.rows.map(({ latest }) => latest.subject ?? "").filter((subject) => subject.includes(RUN)).map((subject) => subject.split(" ")[0] ?? "").sort();
  };

  beforeAll(async () => {
    await signIns.load();
    const { address, password } = users[0]!;
    const found = await signIns.discover(address, new AbortController().signal);
    if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
    phone.person = (url) => person(url, address, password);
    expect(await signIns.signIn(found.server, address)).toMatchObject({ kind: "done" });
    await store.start(signIns.getState().signIns.map((item) => signIns.connection(item, { blocked: jest.fn(), clock: jest.fn() })));
    [ana] = store.getState().accounts as [Account];
    await make("Escalera", `Va "la escalera" corrida, 2 < 3 & el patio > la vereda`, "inbox");
    await make("Patio", "Quedó hermoso", "inbox", { $seen: true, "$label:Obras": true });
    await make("Archivada", "La escalera vieja", "archive", { $seen: true });
    await make("Basura", "Otra escalera", "trash", { $seen: true });
    for (let tries = 0; tries < 60 && (await look(`${RUN} in:anywhere`)).length < 4; tries += 1) await new Promise((go) => { setTimeout(go, 500); });
  });
  afterAll(() => {
    store.close();
  });

  it.each<readonly [string, readonly string[]]>([
    ["escalera", ["Archivada", "Escalera"]],
    ["ESCALÉRA", ["Archivada", "Escalera"]],
    ["escalera in:anywhere", ["Archivada", "Basura", "Escalera"]],
    ["escalera in:trash", ["Basura"]],
    ["escalera is:unread", ["Escalera"]],
    ["escalera is:read newer_than:7d", ["Archivada"]],
    ["escalera older_than:7d", []],
    ["from:lucia patio", ["Escalera", "Patio"]],
    ["escalera has:attachment", []],
    ["label:Obras", ["Patio"]],
    ["label:Obras is:unread", []],
    ["hermoso OR vieja", ["Archivada", "Patio"]],
    ["is:unread", ["Escalera"]],
    ["is:unread newer_than:30d has:attachment", []],
    ["in:inbox newer_than:365d", ["Escalera", "Patio"]],
    ["label:Obras patio newer_than:90d in:anywhere", ["Patio"]],
  ])("%s", async (text, expected) => {
    expect(await look(text)).toEqual(expected);
  });

  it("searches everything by filters alone, where the server does", async () => {
    const everywhere = store.searchFor("is:read newer_than:7d").filtersAlone;
    expect(await look("is:read newer_than:7d")).toEqual(everywhere ? ["Archivada", "Patio"] : ["Patio"]);
    expect(await look("is:unread newer_than:7d")).toEqual(["Escalera"]);
    if (everywhere) expect(await look("is:read newer_than:7d in:anywhere")).toEqual(["Archivada", "Basura", "Patio"]);
  });

  it("marks the words, and shows markup as text", async () => {
    await look(`escalera corrida ${RUN}`);
    const [row] = store.getState().list.rows;
    const key = markKey(ana.key, row!.latest.id);
    for (let tries = 0; tries < 50 && store.getState().marks[key] === undefined; tries += 1) await new Promise((go) => { setTimeout(go, 100); });
    const { subject, preview } = markedOf(store.getState().marks[key]);
    expect(subject?.find(({ isMatch }) => isMatch)?.text).toBe("Escalera");
    expect(preview?.filter(({ isMatch }) => isMatch).map(({ text }) => text)).toContain("escalera");
    expect(plain(preview!)).toContain('"la escalera" corrida, 2');
  });

  it("writes no search in an address", () => {
    expect(urls.join(" ").toLowerCase()).not.toMatch(/escalera|obras|lucia/);
    expect(urls.join(" ")).not.toContain(RUN);
  });
});
