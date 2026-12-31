import type { JmapClient } from "@muu/core/api/jmap";

import { BODY_DAYS } from "../store/bodies";
import { KeptPhone, SERVER } from "../test/keptPhone";
import { MailServer, randomOf } from "../test/mailServer";
import { accountKey } from "./accounts";
import { makeRow } from "./rows";
import type { Acted, MailSource, Outcome } from "./source";
import { INBOX } from "./view";

/**
 * Random stories about everything that is kept at once: the rounds, the text, the files, what
 * the person does, a session that is erased, a copy that is, and a server that is another one,
 * most of them while a request is on its way. A long run asks for more with MUU_SEEDS.
 */
const SEEDS = Number(process.env.MUU_SEEDS ?? 25);
const FIRST_SEED = Number(process.env.MUU_SEED ?? 0);
const START = Date.parse("2026-12-30T12:00:00Z");
const DAY = 86_400;
const REF = { server: SERVER, signInId: "ana", accountId: "a1" };
const KEY = accountKey(REF);
const DONE: Outcome = { refused: [], missed: [], folderGone: false, lost: false };
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function story(seed: number): Promise<{ readonly wrong: readonly string[]; readonly did: ReadonlySet<string> }> {
  const random = randomOf(seed);
  let now = START;
  const wrong: string[] = [];
  const did = new Set<string>();
  const server = new MailServer();
  server.now = () => now;
  const folder = (role: string): string => server.data.folders.find((one) => one.role === role)?.id ?? "";
  for (const [name, role] of [["Inbox", "inbox"], ["Archive", "archive"], ["Spam", "junk"]] as const) server.folder(name, role);
  const add = (): void => {
    server.change(() => server.add(folder(["inbox", "inbox", "archive", "junk"][random(4)] ?? "inbox"), Math.floor(now / 1000) - random(40 * DAY)));
  };
  for (let n = 0; n < 12; n += 1) add();
  const some = <T,>(all: readonly T[]): T | undefined => all[random(all.length)];

  const phone = await new KeptPhone(["ana"], () => now, { small: random(2) === 0 }).start();
  const network: MailSource = {
    page: () => Promise.resolve({ rows: server.live().filter((one) => one.folder === folder("inbox")).map(({ id }) => makeRow(KEY, { id }, [])), position: 0, more: false }),
    act: (_wishes, before): Acted => ({
      id: 1,
      reversible: false,
      settled: turn().then(() => {
        server.change((touch) => {
          for (const message of server.live().filter(({ id }) => before.some((email) => email.id === id))) {
            message.folder = folder("archive");
            touch(message);
          }
        });
        return DONE;
      }),
    }),
    undo: () => undefined,
    again: () => Promise.resolve(new Map()),
    marks: () => Promise.resolve([]),
  };
  let source: MailSource = network;
  const keep = async (): Promise<void> => {
    const session = await server.session();
    const client = { currentSession: session, call: (calls: never, _using: never, signal = new AbortController().signal) => server.call(calls, signal), fetchSession: () => server.session() } as unknown as JmapClient;
    source = phone.mails.keep({ account: { key: KEY, ref: REF }, client, source: network, mailboxes: () => [] });
  };
  await keep();

  /** What the person reads is of the message that they chose, whatever happens meanwhile. */
  const read = async (): Promise<void> => {
    const reading = phone.mails.reading(KEY);
    const chosen = some(server.live());
    if (reading === undefined || chosen === undefined) return;
    const { blob } = chosen;
    const conversation = await reading.conversation(chosen.id).catch(() => undefined);
    const { texts } = await reading.read(conversation ?? []);
    for (const email of conversation ?? []) {
      const text = texts.get(email.id)?.bodyValues?.["1"]?.value;
      if (text !== undefined && !text.startsWith(`<p>${blob} by `)) wrong.push(`read ${text} for ${blob}`);
    }
  };
  /** A file, in pieces, with everything else in between. Its bytes say whose it is. */
  const bytesOf = (blob: string): string => `${blob} `.repeat(20_000);
  const bring = async (): Promise<void> => {
    const files = phone.mails.reading(KEY)?.files;
    const owner = some(server.live())?.blob;
    if (files === undefined || owner === undefined) return;
    const blob = `${owner}-2`;
    const bytes = new TextEncoder().encode(bytesOf(blob));
    const keeping = await files.keep(blob, owner, bytes.length);
    for (let at = 0; at < bytes.length; at += 50_000) {
      await keeping?.add(bytes.slice(at, at + 50_000));
      for (let n = random(4); n > 0; n -= 1) await turn();
    }
    await keeping?.end();
    let back = "";
    try {
      for await (const chunk of (await files.read(blob)) ?? []) back += new TextDecoder().decode(chunk);
    } catch {
      // Erased while it was read: whoever asked goes to the server.
      return;
    }
    if (back !== "" && back !== bytesOf(blob)) wrong.push(`another file for ${blob}`);
  };

  // Erasing and entering again are one after another, as the person and the servers do them.
  let line: Promise<unknown> = Promise.resolve();
  const loose: Promise<unknown>[] = [];
  const inLine = (work: () => Promise<unknown>): void => {
    line = line.then(work);
  };
  const events: readonly (readonly [name: string, work: () => void])[] = [
    ["add", add],
    ["add", add],
    ["delete", () => { server.change((touch) => { const one = some(server.live()); if (one !== undefined) { one.isDead = true; touch(one); } }); }],
    ["spam", () => { server.change((touch) => { const one = some(server.live()); if (one !== undefined) { one.folder = one.folder === folder("junk") ? folder("inbox") : folder("junk"); touch(one); } }); }],
    ["act", () => { const one = some(server.live()); if (one !== undefined) loose.push(source.act([], [{ id: one.id }]).settled); }],
    ["policy", () => { server.policy = `${Number(server.policy) + 1}`; }],
    ["epoch", () => { server.refill(); }],
    ["copy", () => { inLine(() => phone.keeper.eraseMail("ana", "a1").catch(() => undefined)); }],
    ["wipe", () => {
      inLine(async () => {
        const folders = [...phone.stores.held.values()].flatMap(({ accounts }) => accounts.map((account) => account.folder));
        await phone.wipe("ana");
        const { written } = phone.databases;
        for (let n = random(30); n > 0; n -= 1) await turn();
        const left = (await Promise.all(folders.map((one) => phone.sealed.sealedNames(one)))).flat();
        if (phone.mails.reading(KEY) !== undefined || phone.stores.held.size > 0 || left.length > 0 || phone.databases.open > 0 || phone.databases.written !== written) {
          wrong.push(`left after an order: ${[phone.stores.held.size, left.length, phone.databases.open, phone.databases.written - written].join()}`);
        }
        await phone.enter("ana");
        await keep();
      });
    }],
    ["front", () => { phone.mails.setFront(false); loose.push(turn().then(() => { phone.mails.setFront(true); })); }],
    ["read", () => loose.push(read())],
    ["file", () => loose.push(bring())],
    ["time", () => { now += random(3 * DAY) * 1000; }],
  ];
  const happen = (): void => {
    const [name, work] = events[random(events.length)] ?? events[0]!;
    did.add(name);
    work();
  };
  // Half of the requests have something happen while they are on their way.
  server.before = async () => {
    if (random(2) === 0) happen();
    for (let n = random(3); n > 0; n -= 1) await turn();
  };
  for (let steps = 0; steps < 25; steps += 1) {
    happen();
    source.heed?.();
    for (let n = random(12); n > 0; n -= 1) await turn();
  }

  server.before = () => Promise.resolve();
  phone.mails.setFront(true);
  for (let calm = 0, turns = 0; calm < 2; turns += 1) {
    if (turns > 40) throw new Error(`It does not end: ${JSON.stringify(phone.mails.status(KEY))}`);
    await Promise.all(loose.splice(0));
    await line;
    const heard = await phone.sync(KEY)!.hear();
    await phone.still(KEY);
    if (heard && phone.mails.status(KEY)?.phase === "equal") calm += 1;
    else calm = 0;
    // What rested was a pause.
    if (calm === 0) now += 25 * 3_600_000;
  }

  const live = server.live();
  const list = (await source.page(INBOX, undefined, 999)).rows.map(({ latest }) => latest.id).sort();
  const there = live.filter((one) => one.folder === folder("inbox")).map(({ id }) => id).sort();
  if (JSON.stringify(list) !== JSON.stringify(there)) wrong.push(`the list: ${list.join()} and not ${there.join()}`);
  const { writer } = await phone.keeper.openMail("ana", "a1");
  const wanted = new Map(live.filter((one) => one.folder !== folder("junk")).map((one) => [one.blob, one]));
  const bodies = await writer.all("SELECT blob, data FROM body");
  for (const { blob, data } of bodies) {
    if (!wanted.has(String(blob))) wrong.push(`the text of ${blob}, that nobody wants`);
    if (!String(data).includes(`<p>${blob} by ${server.policy}<`)) wrong.push(`the text of ${blob} is ${String(data)}`);
  }
  const has = new Set(bodies.map(({ blob }) => blob));
  for (const { blob, second } of wanted.values()) if (second > now / 1000 - BODY_DAYS * DAY && !has.has(blob)) wrong.push(`no text for ${blob}`);
  const files = phone.mails.reading(KEY)?.files;
  const rows = await writer.all("SELECT blob, owner, name FROM file ORDER BY name");
  const [account] = [...phone.stores.held.values()].flatMap(({ accounts }) => accounts);
  const names = (await phone.sealed.sealedNames(account?.folder ?? "")).sort();
  if (JSON.stringify(names) !== JSON.stringify(rows.map(({ name }) => name).sort())) wrong.push(`files: ${names.join()} and not ${rows.map(({ name }) => name).join()}`);
  for (const { blob, owner } of rows) {
    if (!wanted.has(String(owner))) wrong.push(`a file of ${owner}, that nobody wants`);
    let back = "";
    for await (const chunk of (await files?.read(String(blob))) ?? []) back += new TextDecoder().decode(chunk);
    if (back !== bytesOf(String(blob))) wrong.push(`the file ${blob} is another one`);
  }
  if (phone.databases.strays.length > 0) wrong.push("a database where there was no account");
  await phone.end();
  return { wrong, did };
}

/** One that waits for nobody is told by its number. */
const inTime = <T,>(work: Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    const alarm = setTimeout(() => { reject(new Error("It waits for ever")); }, 60_000);
    work.then(resolve, reject).finally(() => { clearTimeout(alarm); });
  });

it(`${SEEDS} stories end with the mail, the text and the files of the server, and with nothing of what was erased`, async () => {
  const did = new Set<string>();
  for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) {
    const { wrong, did: these } = await inTime(story(seed)).catch((error: unknown) => ({ wrong: [String(error)], did: new Set<string>() }));
    if (wrong.length > 0) throw new Error(`Seed ${seed}:\n${[...new Set(wrong)].slice(0, 12).join("\n")}`);
    for (const one of these) did.add(one);
  }
  if (SEEDS >= 20) expect(did.size).toBe(12);
}, 600_000);
