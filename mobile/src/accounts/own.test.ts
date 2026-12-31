import type { FakeMuu } from "@muu/core/testing/fakeMuu";

import { deskFor } from "../compose/desk";
import type { LocalDraft } from "../compose/draft";
import { outgoingOf } from "../compose/outgoing";
import { newMessage } from "../compose/quote";
import { Writing } from "../compose/writing";
import { safe } from "../reader/files";
import type { Account, AccountRef } from "../state/accounts";
import { MailStore } from "../state/mailStore";
import { companyMuu, KeepingPhone } from "../test/phone";
import { Mailroom } from "./mailroom";
import { SignIns } from "./signIns";

/** The whole phone with its stores on: what becomes of unsent writing (docs/specs/L2-mobile-store.md §6, §8.5). */

const ANA = "ana@aurora.example.com";
const DAY = 24 * 60 * 60_000;

let muu: FakeMuu;
let phone: KeepingPhone;
let app: { readonly signIns: SignIns; readonly store: MailStore; readonly writing: Writing; readonly close: () => void };
let ahead: number;

/** Until what the app does by itself has nothing left to do. Its waits here are of a quarter of a second. */
const calm = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The app opens, on whatever the last one left. */
async function start(): Promise<void> {
  const signIns = new SignIns(phone);
  await signIns.load();
  const store = new MailStore();
  const room = new Mailroom(signIns, store);
  room.open();
  const writing = new Writing(deskFor(store, signIns.drafts!));
  const close = (): void => {
    room.leave();
    store.close();
    writing.close();
  };
  app = { signIns, store, writing, close };
  await writing.load(signIns.getState().signIns.map(({ id }) => id));
  const unfollow = store.subscribe(() => {
    writing.resume();
  });
  app = { ...app, close: () => { unfollow(); close(); } };
  await calm();
}

async function restart(): Promise<void> {
  app.close();
  phone.databases.open = 0;
  await start();
}

async function enter(): Promise<void> {
  const found = await app.signIns.discover(ANA, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  phone.person = (url) => Promise.resolve(muu.signInAt(url, ANA));
  expect(await app.signIns.signIn(found.server, ANA)).toMatchObject({ kind: "done" });
  await calm();
}

const only = () => app.signIns.getState().signIns[0]!;
const account = (): AccountRef => only().accounts[0]!.ref;
const drafts = (): readonly LocalDraft[] => [...app.writing.getState().drafts.values()];
const subjects = (): readonly string[] => drafts().map(({ subject }) => subject);

const message = (subject: string, ref = account(), change: Partial<LocalDraft> = {}): LocalDraft => ({
  ...newMessage({ account: ref, id: `d${subject.length}`, now: Date.now() + ahead, newId: () => "x", identities: [], ownAddresses: [], signature: undefined }).draft,
  to: [{ name: null, email: "bea@example.org" }],
  subject,
  edits: 1,
  ...change,
});

async function write(subject: string): Promise<string> {
  const draft = message(subject);
  await app.writing.begin({ ...draft, edits: 0 });
  app.writing.edit(draft.id, (one) => ({ ...one, subject }));
  await app.writing.flush();
  return draft.id;
}

/** Requests that carry the tokens there are now get no answer, from now on. */
function silenceOld(): () => void {
  const old = [...muu.sessions.keys()];
  const real = phone.fetchImpl;
  Object.assign(phone, {
    fetchImpl: (input: string, init?: RequestInit) => {
      const sent = `${JSON.stringify(init?.headers ?? {})}${typeof init?.body === "string" ? init.body : ""}`;
      return old.some((token) => sent.includes(token)) ? Promise.reject(new TypeError("no answer")) : real(input, init);
    },
  });
  return () => { Object.assign(phone, { fetchImpl: real }); };
}

beforeEach(async () => {
  ahead = 0;
  muu = companyMuu(0);
  phone = new KeepingPhone(muu);
  Object.assign(phone, { now: () => Date.now() + ahead });
  phone.stores.now = () => Date.now() + ahead;
  await start();
});

afterEach(() => {
  app.close();
  // No database was ever opened where its folder was not.
  expect(phone.databases.strays).toEqual([]);
});

it("keeps what somebody writes in the database of its account, and finds it on the next start", async () => {
  await enter();
  await write("Presupuesto");
  expect(phone.writing.held.size).toBe(0);
  await restart();
  expect(subjects()).toEqual(["Presupuesto"]);
  expect(drafts()[0]?.account).toEqual(account());
});

it("keeps the signature of this phone there too", async () => {
  await enter();
  const { signInId, accountId } = account();
  await app.signIns.drafts?.setSignature(signInId, accountId, "Ana, de Aurora");
  await restart();
  expect((await app.signIns.drafts?.settings(signInId))?.signatures).toEqual({ [accountId]: "Ana, de Aurora" });
});

it("makes no database for who only reads: a store that lost its record is not told as something written", async () => {
  await enter();
  await restart();
  expect((await app.signIns.drafts?.settings(only().id))?.signatures).toEqual({});
  expect(phone.stores.writing()).toEqual([]);
  phone.stored.clear();
  await restart();
  expect(phone.stores.held.size + phone.stores.aside.size + phone.stores.keys.size).toBe(0);
  expect(app.signIns.own?.getKept().apart).toEqual([]);
});

describe("what was sealed before there were databases", () => {
  /** An app from before: its drafts, a quote, a file and a signature, sealed one by one. */
  const seal = async (): Promise<void> => {
    await enter();
    app.close();
    const { drafts: old } = phone;
    const { signInId, accountId } = account();
    const answer = message("Con adjunto", account(), { quoted: true, files: [{ id: "f1", name: "plano.pdf", type: "application/pdf", size: 4, copy: old.copyPath({ account: account(), id: "d11" }, "f1") }] });
    await old.save(answer);
    await old.saveQuote(answer, { html: "<p>Hola</p>", text: "Hola" });
    phone.writing.held.set(answer.files[0]?.copy ?? "", "%PDF");
    await old.save(message("Sola"));
    await old.setSignature(signInId, accountId, "Ana");
    // Without a server, so that the files stay here to be looked at.
    phone.online = false;
  };

  const whole = async (): Promise<void> => {
    expect([...subjects()].sort()).toEqual(["Con adjunto", "Sola"]);
    const answer = drafts().find(({ quoted }) => quoted === true);
    expect(await app.signIns.drafts?.quote(answer!)).toEqual({ html: "<p>Hola</p>", text: "Hola" });
    expect(phone.writing.held.get(answer?.files[0]?.copy ?? "")).toBe("%PDF");
    expect((await app.signIns.drafts?.settings(only().id))?.signatures).toEqual({ [account().accountId]: "Ana" });
  };

  it("moves in once, with its quotes, files and signature, and leaves nothing behind", async () => {
    await seal();
    await start();
    await whole();
    expect([...phone.writing.held.keys()].filter((path) => !path.startsWith("mail/"))).toEqual([]);
    await restart();
    await whole();
  });

  it("is whole wherever the phone stops in the middle, and nothing is there twice", async () => {
    let cuts = 0;
    for (let cut = 1; ; cut += 1) {
      app.close();
      muu = companyMuu(0);
      phone = new KeepingPhone(muu);
      await start();
      await seal();
      // Each thing that changes the disk is a step. At one of them the phone goes off, and nothing after it happens.
      let step = 0;
      const { writing, databases } = phone;
      const real = { erase: writing.erase.bind(writing), move: writing.move.bind(writing), seal: writing.seal.bind(writing) };
      const alive = (): Promise<void> => ((step += 1) >= cut ? Promise.reject(new Error("off")) : Promise.resolve());
      Object.assign(writing, {
        erase: async (path: string) => { await alive(); return real.erase(path); },
        move: async (from: string, to: string) => { await alive(); return real.move(from, to); },
        seal: async (path: string, text: string) => { await alive(); return real.seal(path, text); },
      });
      databases.before = alive;
      await start();
      app.close();
      Object.assign(writing, real);
      databases.before = () => Promise.resolve();
      if (step < cut) break;
      cuts += 1;
      await start();
      await whole();
    }
    expect(cuts).toBeGreaterThan(10);
  }, 60_000);

  it("comes when it does, if the phone takes longer than the app waits, and is not said to be shut any more", async () => {
    await seal();
    const move = phone.writing.move.bind(phone.writing);
    let go = (): void => undefined;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    Object.assign(phone.writing, { move: async (from: string, to: string) => { await gate; return move(from, to); } });
    await start();
    expect(subjects()).toEqual([]);
    expect(app.signIns.own?.getKept().shut.get(only().id)).toBe("failed");
    // What is written meanwhile waits for the same, and is not lost.
    const id = await Promise.race([write("Mientras tanto"), calm(50).then(() => "")]);
    expect(id).toBe("");
    go();
    await calm(200);
    expect([...subjects()].sort()).toEqual(["Con adjunto", "Mientras tanto", "Sola"]);
    expect(app.signIns.own?.getKept().shut.size).toBe(0);
    await restart();
    expect([...subjects()].sort()).toEqual(["Con adjunto", "Mientras tanto", "Sola"]);
  });

  it("does not come back as something to send, when its file could not be erased and it was sent since", async () => {
    await seal();
    const { writing } = phone;
    const real = writing.erase.bind(writing);
    Object.assign(writing, { erase: (path: string) => (path.endsWith(".draft") ? Promise.resolve(false) : real(path)) });
    await start();
    const id = drafts().find(({ subject }) => subject === "Sola")?.id ?? "";
    await app.signIns.drafts?.remove({ account: account(), id });
    await restart();
    expect(subjects()).toEqual(["Con adjunto"]);
  });

  it("is told and can be taken, when its account is not listed any more", async () => {
    await seal();
    const [path = "", text = ""] = [...phone.writing.held].find(([one]) => one.endsWith("d11.draft")) ?? [];
    const draft = JSON.parse(text) as LocalDraft;
    phone.writing.held.set(path, JSON.stringify({ ...draft, identityId: "old", account: { ...draft.account, accountId: "gone" } }));
    await start();
    expect(subjects()).toEqual(["Sola"]);
    // Without an answer of the session nothing is said of it.
    expect(app.signIns.own?.getKept().apart).toEqual([]);
    phone.online = true;
    await app.store.reopen();
    await calm();
    const { own } = app.signIns;
    const name = own?.getKept().apart[0]?.name ?? "";
    expect(await own?.readApart(name)).toMatchObject([{ subject: "Con adjunto" }]);
    phone.online = false;
    expect(await own?.takeApart(name, "d11", account())).toBe(true);
    await whole();
    expect(app.writing.find("d11")?.identityId).toBeUndefined();
    expect(own?.getKept().apart).toEqual([]);
    expect([...phone.writing.held.keys()].filter((one) => !one.startsWith("mail/"))).toEqual([]);
  });

  it("loses no later state of a draft whose sealed file could not be erased, when its store is another for a while", async () => {
    await seal();
    const { writing } = phone;
    const real = writing.erase.bind(writing);
    Object.assign(writing, { erase: (path: string) => (path.endsWith(".draft") ? Promise.resolve(false) : real(path)) });
    await start();
    const { store = "" } = only();
    app.writing.edit("d4", (draft) => ({ ...draft, subject: "Sola, y mucho más larga", saved: { emailId: "e4", messageId: "m4@example.com", ours: true, edits: 1 } }));
    // The file that is still there says the same of the server.
    const [path = "", text = ""] = [...writing.held].find(([one]) => one.endsWith("d4.draft")) ?? [];
    writing.held.set(path, JSON.stringify({ ...(JSON.parse(text) as LocalDraft), saved: { emailId: "e4", messageId: "m4@example.com", ours: true, edits: 1 } }));
    await app.writing.flush();
    phone.stores.keys.delete(store);
    await restart();
    phone.online = true;
    await app.store.reopen();
    await calm();
    phone.online = false;
    phone.stores.keys.add(store);
    await app.signIns.own?.settled(only().id);
    await calm(200);
    expect(subjects()).toEqual(expect.arrayContaining(["Sola", "Sola, y mucho más larga"]));
    expect(phone.stores.aside.size).toBe(0);
    // Each with a copy of its own on the server: throwing one away leaves the other's.
    const copies = drafts().filter(({ id }) => id.startsWith("d4")).flatMap(({ saved, creating, old }) => [saved?.emailId, creating, ...(old ?? []).map(({ emailId }) => emailId)]).filter((one) => one !== undefined);
    expect(new Set(copies).size).toBe(copies.length);
    await restart();
    expect(subjects()).toEqual(expect.arrayContaining(["Sola", "Sola, y mucho más larga"]));
  });

  it("a letter called back, whose sealed file still says that it goes out, does not leave from another store", async () => {
    await seal();
    const [path = "", text = ""] = [...phone.writing.held].find(([one]) => one.endsWith("d4.draft")) ?? [];
    const sealed = JSON.stringify({ ...(JSON.parse(text) as LocalDraft), sending: { stage: "queued", messageId: "old@example.com" } });
    phone.writing.held.set(path, sealed);
    await start();
    // Its own store: it goes on from where it was.
    expect(drafts().find(({ id }) => id === "d4")?.sending?.stage).toBeDefined();
    // The person took it back, and the sealed file could not be erased. Then the key is lost.
    app.close();
    phone.writing.held.set(path, sealed);
    phone.stores.keys.delete(only().store ?? "");
    await start();
    expect(app.writing.find("d4")).toMatchObject({ subject: "Sola" });
    expect(app.writing.find("d4")?.sending).toBeUndefined();
    await restart();
    expect(app.writing.find("d4")?.sending).toBeUndefined();
  });

  it("one that was sent is not offered as something to write, in an account that is not listed", async () => {
    await seal();
    for (const [path, text] of [...phone.writing.held].filter(([one]) => one.endsWith(".draft"))) {
      const draft = JSON.parse(text) as LocalDraft;
      const sent = { stage: "gone", messageId: "m@example.com", emailId: "e1" } as const;
      phone.writing.held.set(path, JSON.stringify({ ...draft, ...(draft.id === "d4" ? { sending: sent } : {}), account: { ...draft.account, accountId: "gone" } }));
    }
    await start();
    phone.online = true;
    await app.store.reopen();
    await calm();
    const { own } = app.signIns;
    const name = own?.getKept().apart[0]?.name ?? "";
    expect((await own?.readApart(name))?.map(({ subject }) => subject)).toEqual(["Con adjunto"]);
    expect(await own?.takeApart(name, "d4", account())).toBe(false);
    expect(await own?.takeApart(name, "d11", account())).toBe(true);
    expect(own?.getKept().apart).toEqual([]);
    expect(subjects()).toEqual(["Con adjunto"]);
  });

  it("goes on being there when one of them cannot be read, and the others move", async () => {
    await seal();
    const path = [...phone.writing.held.keys()].find((one) => one.endsWith("d4.draft")) ?? "";
    const { writing } = phone;
    const real = writing.unseal.bind(writing);
    Object.assign(writing, { unseal: (one: string) => (one === path ? Promise.reject(new Error("no key")) : real(one)) });
    await start();
    expect(subjects()).toEqual(["Con adjunto"]);
    expect(app.signIns.own?.getKept().shut.get(only().id)).toBe("failed");
    expect(writing.held.has(path)).toBe(true);
    Object.assign(writing, { unseal: real });
    await restart();
    await whole();
  });
});

describe("an order, with stores that never answer", () => {
  const hang = (): (() => void) => {
    const { stores } = phone;
    const { order, carryOut, targets, open, orders } = stores;
    const never = (): Promise<never> => new Promise(() => undefined);
    Object.assign(stores, { order: never, carryOut: never, targets: never, open: never, orders: never });
    return () => { Object.assign(stores, { order, carryOut, targets, open, orders }); };
  };

  it.each(["wipe", "removed"] as const)("%s: the rest is gone in time, nothing says it is done, and the next start finishes", async (reason) => {
    await enter();
    const { id } = only();
    await write("Un secreto");
    phone.writing.held.set(`${safe(id)}/old.draft`, "sealed before");
    await phone.files.write(`${safe(id)}/blob/a.pdf`, new Uint8Array(3), false);
    const answer = hang();
    const before = Date.now();
    if (reason === "wipe") await app.signIns.end(id, { reason: "user_revoked", wipe: true });
    else expect(await app.signIns.remove(id)).toBe(false);
    // Five seconds, twenty times shorter.
    expect(Date.now() - before).toBeLessThan(1_500);
    expect([...phone.stored.keys()].filter((name) => name.startsWith("tokens."))).toEqual([]);
    expect(phone.held.size + phone.writing.held.size + phone.files.paths().length).toBe(0);
    expect(only().ended).toMatchObject({ wipe: true, erased: false });
    expect(subjects()).toEqual([]);

    // The next one does not answer either, and the app opens all the same.
    await restart();
    expect(only().ended).toMatchObject({ erased: false });
    answer();
    await restart();
    expect(app.signIns.getState().signIns.map(({ ended }) => ended?.erased)).toEqual(reason === "wipe" ? [true] : []);
    expect(phone.stores.held.size + phone.stores.aside.size + phone.stores.keys.size + phone.stores.ordered.size).toBe(0);
  });

  it("an order that is read late is carried out in the same start", async () => {
    await enter();
    const { store = "" } = only();
    await write("Un secreto");
    // Cut between the order and the record: only the folder of orders knows.
    await phone.stores.order("removed", [store], [], null, null);
    const { orders } = phone.stores;
    let answer = (): void => undefined;
    Object.assign(phone.stores, { orders: () => new Promise((resolve) => { answer = () => { resolve(orders()); }; }) });
    await restart();
    expect(app.signIns.getState().signIns).toHaveLength(1);
    Object.assign(phone.stores, { orders });
    answer();
    await calm(300);
    expect(app.signIns.getState().signIns).toEqual([]);
    expect(phone.stores.held.size + phone.stores.ordered.size + phone.held.size).toBe(0);
  });

  it("nor with a database that never finishes opening", async () => {
    await enter();
    const { id } = only();
    phone.databases.hangs = true;
    await restart();
    const before = Date.now();
    await app.signIns.end(id, { reason: "user_revoked", wipe: true });
    expect(Date.now() - before).toBeLessThan(1_500);
    expect([...phone.stored.keys()].filter((name) => name.startsWith("tokens."))).toEqual([]);
    phone.databases.hangs = false;
    await restart();
    expect(only().ended?.erased).toBe(true);
  });
});

describe("an order, with a phone whose Keystore hangs outside of the stores", () => {
  const never = (): Promise<never> => new Promise(() => undefined);

  it.each(["wipe", "removed"] as const)("%s: a vault that does not take the record holds nothing back", async (reason) => {
    await enter();
    const { id } = only();
    await write("Un secreto");
    phone.writing.held.set(`${safe(id)}/old.draft`, "sealed before");
    const set = phone.vault.set.bind(phone.vault);
    Object.assign(phone.vault, { set: never });
    const before = Date.now();
    if (reason === "wipe") await app.signIns.end(id, { reason: "user_revoked", wipe: true });
    else await app.signIns.remove(id);
    expect(Date.now() - before).toBeLessThan(1_500);
    expect([...phone.stored.keys()].filter((name) => name.startsWith("tokens."))).toEqual([]);
    expect(phone.held.size + phone.writing.held.size + phone.stores.held.size + phone.stores.keys.size).toBe(0);
    expect(subjects()).toEqual([]);
    Object.assign(phone.vault, { set });
    await restart();
    expect(app.signIns.getState().signIns.filter(({ ended }) => ended?.erased !== true)).toEqual([]);
  });

  it("the key of the session that does not go holds back nothing else, and it is not said to be done", async () => {
    await enter();
    const { id } = only();
    await write("Un secreto");
    const erase = phone.keys.erase.bind(phone.keys);
    Object.assign(phone.keys, { erase: never });
    const before = Date.now();
    await app.signIns.end(id, { reason: "user_revoked", wipe: true });
    expect(Date.now() - before).toBeLessThan(1_500);
    expect([...phone.stored.keys()].filter((name) => name.startsWith("tokens."))).toEqual([]);
    expect(phone.stores.held.size).toBe(0);
    expect(only().ended).toMatchObject({ erased: false });
    Object.assign(phone.keys, { erase });
    await restart();
    expect(only().ended).toMatchObject({ erased: true });
    expect(phone.held.size).toBe(0);
  });
});

it("closes the databases before an order erases them, and a save that comes late brings nothing back", async () => {
  await enter();
  const draft = message("Tarde");
  await write("Un secreto");
  const { drafts: folder } = app.signIns;
  expect(await app.signIns.remove(only().id)).toBe(true);
  expect(phone.databases.open).toBe(0);
  await expect(folder?.save(draft)).rejects.toThrow();
  expect(phone.databases.open).toBe(0);
  expect(phone.stores.writing()).toEqual([]);
});

describe("a session that ended", () => {
  it("keeps the last letter typed, closed and out of sight, also on the next start", async () => {
    await enter();
    const id = await write("Presup");
    app.writing.edit(id, (draft) => ({ ...draft, subject: "Presupuesto" }));
    await app.signIns.end(only().id, { reason: "password_changed", wipe: false });
    await calm();
    expect(subjects()).toEqual([]);
    expect(phone.databases.open).toBe(0);
    await restart();
    expect(subjects()).toEqual([]);
    expect(phone.databases.open).toBe(0);
    await enter();
    expect(subjects()).toEqual(["Presupuesto"]);
  });
});

describe("ninety days without the server", () => {
  it("erase the copy, and close what is unsent until the server answers", async () => {
    await enter();
    await write("Presupuesto");
    const { store = "" } = only();
    phone.stores.held.get(store)?.files.get(account().accountId)?.add("mail.db");
    phone.online = false;
    ahead = 91 * DAY;
    await restart();
    expect(phone.stores.copies()).toEqual([]);
    expect(subjects()).toEqual([]);
    expect(phone.databases.open).toBe(0);
    expect(app.signIns.own?.getKept().shut.get(only().id)).toBe("locked");
    expect([...phone.stored.keys()].some((name) => name.startsWith("tokens."))).toBe(true);
    phone.online = true;
    ahead = 0;
    phone.stores.now = () => Date.now();
    await app.store.reopen();
    await calm();
    expect(subjects()).toEqual(["Presupuesto"]);
    expect(app.signIns.own?.getKept().shut.size).toBe(0);
  });
});

describe("entering again", () => {
  /** A message that waits to go out, with its file, when the session ends. */
  const waiting = async (): Promise<string> => {
    await enter();
    phone.online = false;
    const id = await write("Con archivo");
    await app.writing.attach(id, { name: "plano.pdf", type: "application/pdf", size: 4 }, (path) => {
      phone.writing.held.set(path, "%PDF");
      return Promise.resolve(4);
    });
    expect(app.writing.send(id)).toBeUndefined();
    await app.writing.flush();
    phone.online = true;
    return id;
  };

  it("takes the store when there was no order: the message goes on, with its file", async () => {
    const id = await waiting();
    const { store } = only();
    muu.endSessions("password_changed", false);
    await app.signIns.end(only().id, { reason: "password_changed", wipe: false });
    app.close();
    // As if the app had been opened just to enter: nothing goes up meanwhile.
    const old = only().id;
    await enter();
    expect(only().id).not.toBe(old);
    expect(only().store).toBe(store);
    const draft = app.writing.find(id);
    expect(draft?.account.signInId).toBe(only().id);
    expect(draft?.sending).toBeDefined();
    expect(phone.writing.held.get(draft?.files[0]?.copy ?? "")).toBe("%PDF");
    expect([...phone.held.keys()]).toEqual([only().id]);
  });

  it("erases, and inherits nothing, when the old session had an order that was not heard", async () => {
    await waiting();
    const { store } = only();
    await app.signIns.end(only().id, { reason: "password_changed", wipe: false });
    muu.endSessions("user_revoked", true);
    await enter();
    expect(only().store).not.toBe(store);
    expect(drafts()).toEqual([]);
    expect(phone.stores.writing().filter((path) => !path.startsWith(only().store ?? "?"))).toEqual([]);
    expect([...phone.writing.held.keys()]).toEqual([]);
  });

  it("gives back drafts, and nothing leaves by itself, when the server does not know the old session", async () => {
    const id = await waiting();
    const { store = "" } = only();
    phone.stores.held.get(store)?.files.get(account().accountId)?.add("mail.db");
    await app.signIns.end(only().id, { reason: "password_changed", wipe: false });
    muu.sessions.clear();
    await enter();
    expect(only().store).toBe(store);
    expect(phone.stores.copies()).toEqual([]);
    expect(app.writing.find(id)).toMatchObject({ subject: "Con archivo" });
    expect(app.writing.find(id)?.sending).toBeUndefined();
    await restart();
    expect(app.writing.find(id)?.sending).toBeUndefined();
    expect(only().asDrafts).toEqual([]);
  });

  it("that fails halfway leaves the session there was as it was, with its store", async () => {
    await enter();
    const id = await write("Presupuesto");
    const { id: old, store } = only();
    const answer = silenceOld();
    const set = phone.vault.set.bind(phone.vault);
    Object.assign(phone.vault, { set: (name: string, value: string) => (name === "former" ? Promise.reject(new Error("no room")) : set(name, value)) });
    const found = await app.signIns.discover(ANA, new AbortController().signal);
    if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
    expect(await app.signIns.signIn(found.server, ANA)).toMatchObject({ kind: "failed" });
    Object.assign(phone.vault, { set });
    answer();
    await calm();
    expect(only()).toMatchObject({ id: old, store });
    expect(app.writing.find(id)?.subject).toBe("Presupuesto");
    const next = await write("Otra carta");
    expect(app.writing.getState().unstored.has(next)).toBe(false);
    await restart();
    expect([...subjects()].sort()).toEqual(["Otra carta", "Presupuesto"]);
    expect(phone.stores.aside.size).toBe(0);
  });

  it("cut before the new sign-in was there, does not take the store from the one that goes on", async () => {
    await enter();
    await write("Presupuesto");
    // What is written down first, in case the old session does not answer.
    phone.stored.set("former", JSON.stringify([{ record: JSON.parse(phone.stored.get(`signin.${only().id}`) ?? "") as object }]));
    await restart();
    await calm(200);
    expect(subjects()).toEqual(["Presupuesto"]);
    expect(phone.stores.aside.size).toBe(0);
    expect(phone.stored.has("former")).toBe(false);
  });

  describe("without an answer of the old session", () => {
    const enterInSilence = async (): Promise<{ readonly id: string; readonly old: string; readonly answer: () => void }> => {
      const id = await waiting();
      const old = only().id;
      await app.signIns.end(old, { reason: "password_changed", wipe: false });
      const answer = silenceOld();
      await enter();
      return { id, old, answer };
    };

    it("begins another store, and the old one waits with what it is asked with", async () => {
      const { old } = await enterInSilence();
      expect(drafts()).toEqual([]);
      expect(phone.stores.aside.size).toBe(1);
      expect(phone.held.has(old)).toBe(true);
      expect(app.signIns.own?.getKept().apart).toMatchObject([{ access: "waiting", address: ANA }]);
      await expect(app.signIns.own?.readApart(app.signIns.own.getKept().apart[0]?.name ?? "")).rejects.toThrow();
      await restart();
      expect(phone.held.has(old)).toBe(true);
      expect(phone.stores.aside.size).toBe(1);
    });

    it("adds the writing to the new one when it answers later that there was no order", async () => {
      const { id, old, answer } = await enterInSilence();
      await write("Nuevo");
      answer();
      muu.endSessions("password_changed", false);
      const session = [...muu.sessions.values()].at(-1)!;
      session.over = undefined;
      await restart();
      await calm(200);
      expect([...subjects()].sort()).toEqual(["Con archivo", "Nuevo"]);
      const draft = app.writing.find(id);
      expect(phone.writing.held.get(draft?.files[0]?.copy ?? "") ?? draft?.files[0]?.blobId).toBeDefined();
      expect(phone.stores.aside.size).toBe(0);
      expect(phone.held.has(old)).toBe(false);
      await restart();
      expect(phone.stored.has("former")).toBe(false);
    });

    it("erases the writing when it answers later that there was one, and the new store stays", async () => {
      const { old, answer } = await enterInSilence();
      await write("Nuevo");
      answer();
      const session = [...muu.sessions.values()].at(-1)!;
      muu.endSessions("user_revoked", true);
      session.over = undefined;
      await restart();
      await calm(200);
      expect(subjects()).toEqual(["Nuevo"]);
      expect(phone.stores.aside.size).toBe(0);
      expect(phone.held.has(old)).toBe(false);
      expect(phone.stores.ordered.size).toBe(0);
    });

    it("an order for the new session takes the old one with it", async () => {
      const { old } = await enterInSilence();
      expect(await app.signIns.remove(only().id)).toBe(true);
      expect(phone.stores.aside.size + phone.stores.held.size + phone.stores.keys.size).toBe(0);
      expect(phone.held.has(old)).toBe(false);
      expect([...phone.stored.keys()].filter((name) => name.startsWith("tokens.") || name === "former")).toEqual([]);
    });
  });
});

/** What the server says that the accounts are. */
async function say(accounts: readonly Account[]): Promise<void> {
  app.signIns.connection(only(), { blocked: () => undefined, clock: () => undefined }).onAccounts?.(accounts);
  await calm();
}

describe("an account that its session does not list", () => {
  let mine: readonly Account[];
  const leave = async (): Promise<void> => {
    mine = only().accounts;
    await say([]);
    expect(phone.databases.open).toBe(0);
    ahead += 61_000;
    await say([]);
  };
  const comeBack = async (): Promise<void> => {
    await say(mine);
  };

  it("takes its writing off the screen, and it is back when the account is", async () => {
    await enter();
    await write("Presupuesto");
    await leave();
    expect(subjects()).toEqual([]);
    expect(phone.stores.aside.size).toBe(1);
    await comeBack();
    expect(subjects()).toEqual(["Presupuesto"]);
    expect(phone.stores.aside.size).toBe(0);
    await restart();
    expect(subjects()).toEqual(["Presupuesto"]);
  });

  it.each([
    [DAY - 120_000, true],
    [DAY + 60_000, false],
  ])("a message on its way that waited %d ms goes on: %s", async (ms, goesOn) => {
    await enter();
    phone.online = false;
    const id = await write("Presupuesto");
    app.writing.send(id);
    await app.writing.flush();
    await leave();
    ahead += ms;
    await comeBack();
    expect(app.writing.find(id)?.subject).toBe("Presupuesto");
    expect(app.writing.find(id)?.sending !== undefined).toBe(goesOn);
  });

  it("is of another mailbox when its address changed: nothing written for the first leaves from it", async () => {
    await enter();
    phone.online = false;
    const id = await write("Para otra casilla");
    app.writing.send(id);
    await app.writing.flush();
    const ref = account();
    expect(app.signIns.drafts?.isOf?.(ref, "help@aurora.example.com")).toBe(false);
    await say(only().accounts.map((one) => ({ ...one, address: "help@aurora.example.com" })));
    expect(drafts()).toEqual([]);
    expect(phone.stores.aside.size).toBe(1);
  });
});

describe("sealed folders of nobody", () => {
  const LOST = "lost_5f_1/d1.draft";
  const isThere = (): boolean => phone.writing.held.has(LOST);
  const openOn = async (day: number): Promise<void> => {
    ahead = day * DAY;
    await restart();
  };

  it("end at ninety days, on the second day that it is true, and not the ones of a sign-in", async () => {
    await enter();
    phone.writing.held.set(LOST, "sealed");
    const mine = `${safe(only().id)}/bad.draft`;
    phone.writing.held.set(mine, "not a draft");
    phone.online = false;
    await openOn(0);
    await openOn(89);
    expect(isThere()).toBe(true);
    await openOn(91);
    await openOn(91);
    expect(isThere()).toBe(true);
    await openOn(92);
    expect(isThere()).toBe(false);
    expect(phone.writing.held.has(mine)).toBe(true);
    expect(phone.stored.has("unclaimed")).toBe(false);
  });

  it("stay when it was the clock, and when their sign-in is there again", async () => {
    await enter();
    phone.writing.held.set(LOST, "sealed");
    phone.online = false;
    await openOn(0);
    await openOn(400);
    await openOn(1);
    await openOn(2);
    expect(isThere()).toBe(true);
    // A server says the time, with the phone's clock ahead on every start.
    phone.online = true;
    const real = phone.fetchImpl;
    Object.assign(phone, {
      fetchImpl: async (input: string, init?: RequestInit) => {
        const answer = await real(input, init);
        const headers = new Headers(answer.headers);
        headers.set("date", new Date().toUTCString());
        return new Response(answer.body, { status: answer.status, headers });
      },
    });
    for (const day of [400, 401, 402]) {
      await openOn(day);
      await app.signIns.askAboutEnded();
      await calm();
    }
    expect(isThere()).toBe(true);
  });
});

it("a message on its way that comes back without its key says that it did not go out, until somebody opens it", async () => {
  await enter();
  phone.online = false;
  const id = await write("Presupuesto");
  app.writing.send(id);
  await app.writing.flush();
  const { store = "" } = only();
  phone.stores.keys.delete(store);
  await restart();
  phone.stores.keys.add(store);
  phone.online = true;
  await restart();
  const said = (): readonly string[] => outgoingOf(app.writing.getState(), Date.now()).map(({ kind }) => kind);
  expect(app.writing.find(id)?.sending).toBeUndefined();
  expect(said()).toEqual(["cameBack"]);
  // Also when it is safe in Drafts, and on another start.
  await calm(200);
  await restart();
  expect(said()).toEqual(["cameBack"]);
  app.writing.reopen(id);
  app.writing.leave(id);
  await app.writing.flush();
  expect(said()).not.toContain("cameBack");
  await restart();
  expect(said()).not.toContain("cameBack");
});

describe("what is kept apart", () => {
  /** Written in a mailbox that Ana does not have any more. */
  const apart = async (): Promise<string> => {
    await enter();
    await write("Presupuesto");
    await say(only().accounts.map((one) => ({ ...one, address: "help@aurora.example.com" })));
    return app.signIns.own?.getKept().apart[0]?.name ?? "";
  };

  it("is listed for who has that session, taken to an account as a draft, and then it is not there", async () => {
    const name = await apart();
    const { own } = app.signIns;
    expect(own?.getKept().apart).toMatchObject([{ access: "open", address: ANA }]);
    const [draft] = (await own?.readApart(name)) ?? [];
    expect(draft).toMatchObject({ subject: "Presupuesto", account: { signInId: "" } });
    expect(await own?.takeApart(name, draft?.id ?? "", account())).toBe(true);
    expect(subjects()).toEqual(["Presupuesto"]);
    expect(phone.stores.aside.size).toBe(0);
    expect(own?.getKept().apart).toEqual([]);
  });

  it("keeps its files when the account it goes to has no room", async () => {
    await enter();
    phone.online = false;
    const id = await write("Presupuesto");
    await app.writing.attach(id, { name: "plano.pdf", type: "application/pdf", size: 4 }, (path) => {
      phone.writing.held.set(path, "%PDF");
      return Promise.resolve(4);
    });
    await app.writing.flush();
    phone.online = true;
    await say(only().accounts.map((one) => ({ ...one, address: "help@aurora.example.com" })));
    const { own } = app.signIns;
    const name = own?.getKept().apart[0]?.name ?? "";
    const files = (): string[] => [...phone.writing.held.keys()];
    const before = files();
    expect(before).toEqual([expect.stringContaining("/.aside/")]);
    phone.databases.before = () => Promise.reject(new Error("disk is full"));
    await expect(own?.takeApart(name, id, account())).rejects.toThrow();
    expect(files()).toEqual(before);
    phone.databases.before = () => Promise.resolve();
    expect(await own?.takeApart(name, id, account())).toBe(true);
    expect(phone.writing.held.get(app.writing.find(id)?.files[0]?.copy ?? "")).toBe("%PDF");
  });

  it("goes to another account once, although it is cut before it leaves the first place", async () => {
    await enter();
    const id = await write("Presupuesto");
    await say(only().accounts.map((one) => ({ ...one, address: "help@aurora.example.com" })));
    const { own } = app.signIns;
    const name = own?.getKept().apart[0]?.name ?? "";
    phone.databases.before = (commands) => (commands[0]?.[0].startsWith("DELETE FROM draft") === true ? Promise.reject(new Error("off")) : Promise.resolve());
    await expect(own?.takeApart(name, id, account())).rejects.toThrow();
    phone.databases.before = () => Promise.resolve();
    expect(await own?.takeApart(name, id, account())).toBe(true);
    expect(subjects()).toEqual(["Presupuesto"]);
    expect(await app.signIns.drafts?.loadOf(only().id)).toHaveLength(1);
    expect(phone.stores.aside.size).toBe(0);
  });

  it("does not offer one that was sent, and ends when it is all that is left", async () => {
    await enter();
    await write("Presupuesto");
    const sent = message("Ya salio", account(), { sending: { stage: "gone", messageId: "m@example.com", emailId: "e1" } });
    await app.signIns.drafts?.save(sent);
    await say(only().accounts.map((one) => ({ ...one, address: "help@aurora.example.com" })));
    const { own } = app.signIns;
    const name = own?.getKept().apart[0]?.name ?? "";
    const found = (await own?.readApart(name)) ?? [];
    expect(found.map(({ subject }) => subject)).toEqual(["Presupuesto"]);
    expect(await own?.takeApart(name, sent.id, account())).toBe(false);
    expect(await own?.takeApart(name, found[0]?.id ?? "", account())).toBe(true);
    expect(phone.stores.aside.size).toBe(0);
    expect(subjects()).toEqual(["Presupuesto"]);
  });

  it("can be erased one by one", async () => {
    const name = await apart();
    const { own } = app.signIns;
    const [draft] = (await own?.readApart(name)) ?? [];
    expect(await own?.eraseApart(name, draft?.id ?? "")).toBe(true);
    expect(phone.stores.aside.size).toBe(0);
    expect(drafts()).toEqual([]);
  });

  it("opens for nobody whose session is over, or did not answer yet, and can be erased all the same", async () => {
    const name = await apart();
    phone.online = false;
    await restart();
    let { own } = app.signIns;
    expect(own?.getKept().apart).toMatchObject([{ access: "waiting", address: undefined }]);
    await expect(own?.readApart(name)).rejects.toThrow();
    await app.signIns.end(only().id, { reason: "password_changed", wipe: false });
    await restart();
    ({ own } = app.signIns);
    expect(own?.getKept().apart).toMatchObject([{ access: "signIn", address: undefined }]);
    await expect(own?.readApart(name)).rejects.toThrow();
    expect(await own?.eraseApart(name)).toBe(true);
    expect(phone.stores.aside.size).toBe(0);
  });

  it("says that it cannot be opened, and goes on trying, while its key is not there", async () => {
    await enter();
    await write("Presupuesto");
    const { store = "" } = only();
    phone.stores.keys.delete(store);
    await restart();
    expect(app.signIns.own?.getKept().apart).toMatchObject([{ access: "lost" }]);
    await write("Mientras tanto");
    phone.stores.keys.add(store);
    await restart();
    expect([...subjects()].sort()).toEqual(["Mientras tanto", "Presupuesto"]);
    expect(phone.stores.aside.size).toBe(0);
  });
});

describe("a database that is damaged", () => {
  /** The library's codes: a page that is not what was written, wherever these texts are. */
  const spoil = (isBad: (sql: string, params: readonly unknown[]) => boolean): void => {
    const { own } = [...phone.stores.held.values()][0]!.accounts[0]!;
    phone.databases.fails = (_file, sql, params, key) => (key === own && isBad(sql, params) ? 11 : undefined);
  };
  /** Closed and opened again, it goes on being so. */
  const isLook = (sql: string): boolean => sql.startsWith("PRAGMA quick_check");
  const asides = (): readonly string[] => [...phone.stores.aside.values()].map(({ about }) => about.reason);

  it("gives back everything that can be read, by itself, and says that there was more", async () => {
    await enter();
    for (const subject of ["One", "Three", "Fourth"]) await write(subject);
    // The page of the second: the names are in others.
    spoil((sql, params) => isLook(sql) || sql.startsWith("SELECT id, data FROM draft ORDER") || (sql.startsWith("SELECT id, data FROM draft WHERE") && params[0] === "d5") || sql.startsWith("DELETE FROM draft"));
    await restart();
    await calm(300);
    expect([...subjects()].sort()).toEqual(["Fourth", "One"]);
    expect(asides()).toEqual(["damaged"]);
    const [apart] = app.signIns.own!.getKept().apart;
    expect(apart).toMatchObject({ isDamaged: true, access: "open" });
    // What came back is not offered twice, and what is written from now on is stored.
    expect(await app.signIns.own!.readApart(apart!.name)).toEqual([]);
    // Nor told again each time that the session answers: somebody may be writing in it.
    const told: unknown[] = [];
    const unhear = app.signIns.own!.subscribe((event) => {
      if (event.kind === "opened") told.push(...event.drafts);
    });
    await app.signIns.own!.settled(only().id);
    unhear();
    expect(told).toEqual([]);
    await write("Afterwards");
    await restart();
    expect([...subjects()].sort()).toEqual(["Afterwards", "Fourth", "One"]);
  });

  it("goes when nothing of it was lost", async () => {
    await enter();
    await write("One");
    spoil((sql) => isLook(sql) || sql.includes("FROM setting"));
    await app.signIns.own!.settings(only().id);
    await calm(300);
    expect(subjects()).toEqual(["One"]);
    expect(asides()).toEqual([]);
    expect(app.signIns.own!.getKept().apart).toEqual([]);
  });

  it("does not leave twice from one that cannot be changed any more", async () => {
    await enter();
    await write("One");
    spoil((sql) => isLook(sql) || /^DELETE FROM (draft|quote) WHERE (id|draft) =/.test(sql) || sql.startsWith("SELECT id, data FROM draft ORDER") || sql.includes("FROM quote"));
    await restart();
    await calm(300);
    expect(subjects()).toEqual(["One"]);
    const id = drafts()[0]!.id;
    app.writing.discard(id);
    await calm(300);
    await restart();
    await calm(300);
    expect(subjects()).toEqual([]);
  });

  it("that does not open at all begins again, and what cannot be read waits there", async () => {
    await enter();
    await write("One");
    spoil((sql) => !/^PRAGMA (cipher_version|compile_options)/.test(sql));
    await restart();
    await calm(300);
    expect(subjects()).toEqual([]);
    expect(asides()).toEqual(["damaged"]);
    await write("Afterwards");
    await restart();
    expect(subjects()).toEqual(["Afterwards"]);
    expect(app.signIns.own!.getKept().apart).toMatchObject([{ isDamaged: true }]);
  });

  describe("again and again", () => {
    /** One more: with a letter that can be read and one that cannot. */
    const damage = async (n: number, code = 11): Promise<void> => {
      await write(`Read${"!".repeat(n)}`);
      const lost = message("x".repeat(50 + n));
      await app.signIns.own!.save(lost);
      const { own } = [...phone.stores.held.values()][0]!.accounts[0]!;
      const before = phone.databases.fails;
      phone.databases.fails = (file, sql, params, key) => {
        if (key !== own) return before(file, sql, params, key);
        if (isLook(sql) || sql.startsWith("SELECT id, data FROM draft ORDER") || sql.startsWith("DELETE FROM draft")) return 11;
        return sql.startsWith("SELECT id, data FROM draft WHERE") && params[0] === lost.id ? code : undefined;
      };
      ahead += 1_000;
      await restart();
      await calm(300);
    };

    it("does not fill the phone: the oldest goes, and it is said until somebody sees it", async () => {
      await enter();
      for (let n = 1; n <= 3; n += 1) await damage(n);
      const [oldest] = [...phone.stores.aside.keys()];
      expect([phone.stores.aside.size, app.signIns.own!.getKept().isLost]).toEqual([3, false]);
      await damage(4);
      expect(phone.stores.aside.size).toBe(3);
      expect(phone.stores.aside.has(oldest!)).toBe(false);
      expect([...subjects()].sort()).toEqual(["Read!", "Read!!", "Read!!!", "Read!!!!"]);
      expect(app.signIns.own!.getKept().isLost).toBe(true);
      await restart();
      expect(app.signIns.own!.getKept().isLost).toBe(true);
      await app.signIns.own!.sawLost();
      expect(app.signIns.own!.getKept().isLost).toBe(false);
      await restart();
      expect(app.signIns.own!.getKept().isLost).toBe(false);
    }, 60_000);

    it("brings the last state of each letter, and none that was thrown away since", async () => {
      await enter();
      const [changed, thrown] = [await write("One"), await write("Thrown away")];
      await damage(1);
      expect([...subjects()].sort()).toEqual(["One", "Read!", "Thrown away"]);
      app.writing.edit(changed, (one) => ({ ...one, subject: "Changed" }));
      app.writing.discard(thrown);
      await app.writing.flush();
      await calm(300);
      await damage(2);
      expect(phone.stores.aside.size).toBe(2);
      expect([...subjects()].sort()).toEqual(["Changed", "Read!", "Read!!"]);
    }, 60_000);

    it("keeps one that may be read another day", async () => {
      await enter();
      await damage(1, 10);
      for (let n = 2; n <= 5; n += 1) await damage(n);
      const [first] = [...phone.stores.aside.keys()];
      expect(phone.stores.aside.size).toBe(4);
      expect(first).toBeDefined();
    }, 60_000);
  });

  it("is not one that fails in a way that nobody knows", async () => {
    await enter();
    await write("One");
    const { own } = [...phone.stores.held.values()][0]!.accounts[0]!;
    phone.databases.fails = (_file, sql, _params, key) => (key === own && !sql.startsWith("PRAGMA") ? 10 : undefined);
    await restart();
    await calm(300);
    expect(asides()).toEqual([]);
    phone.databases.fails = () => undefined;
    await restart();
    expect(subjects()).toEqual(["One"]);
  });
});
