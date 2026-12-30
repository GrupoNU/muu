import type { FakeMuu } from "@muu/core/testing/fakeMuu";

import { newMessage } from "../compose/quote";
import { safe } from "../reader/files";
import { MailStore } from "../state/mailStore";
import { companyMuu, TestPhone } from "../test/phone";
import { isInsecure, problemOf, SignIns, type SignInOutcome } from "./signIns";

const ANA = "ana@aurora.example.com";
const signal = new AbortController().signal;
const quiet = { blocked: jest.fn(), clock: jest.fn() };

let aurora: FakeMuu;
let litoral: FakeMuu;
let phone: TestPhone;
let signIns: SignIns;

beforeEach(async () => {
  jest.clearAllMocks();
  aurora = companyMuu(0);
  litoral = companyMuu(1);
  phone = new TestPhone(aurora, litoral);
  signIns = new SignIns(phone);
  await signIns.load();
});

/** From the address to the end, as the person does it. */
async function enter(address = ANA, muu = aurora, at = signIns): Promise<SignInOutcome> {
  const found = await at.discover(address, signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  phone.person = (url) => Promise.resolve(muu.signInAt(url, address));
  return at.signIn(found.server, address);
}

/** One left open asks again for ever, and Jest would not end by itself. */
const opened: MailStore[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

async function openMail(at = signIns): Promise<MailStore> {
  const store = new MailStore();
  opened.push(store);
  await store.start(at.getState().signIns.map((item) => at.connection(item, quiet)));
  return store;
}

describe("adding an account", () => {
  it("ends with its mail on the screen", async () => {
    expect(await enter()).toMatchObject({ kind: "done" });
    const state = (await openMail()).getState();
    expect(state.accounts).toMatchObject([{ name: "Aurora Arquitectura", address: ANA }]);
    expect(state.list.rows[0]?.latest.subject).toBe("Re: Planos de la casa Rivas");
    // And the next start knows the account before its server answers.
    expect(signIns.getState().signIns[0]?.accounts[0]?.name).toBe("Aurora Arquitectura");
  });

  it("never sends the part before the @ to find the server, nor stores a password", async () => {
    await signIns.discover(ANA, signal);
    expect(JSON.stringify(aurora.log)).not.toContain("ana");
    await enter();
    expect([...phone.stored.keys()].sort()).toEqual([
      "client.correo.aurora.example.com",
      expect.stringMatching(/^signin\./),
      "signins",
      expect.stringMatching(/^tokens\./),
    ]);
  });

  it("registers once per server and makes a key per sign-in", async () => {
    await enter();
    await enter("ana@litoral.example.com", litoral);
    await enter("otra@aurora.example.com");
    expect(aurora.log.filter(({ path }) => path === "/oauth/register")).toHaveLength(1);
    expect(phone.held.size).toBe(3);
    expect(signIns.getState().signIns.map(({ login }) => login)).toEqual([
      ANA,
      "ana@litoral.example.com",
      "otra@aurora.example.com",
    ]);
  });

  it("leaves nothing when the person closes the page or goes back on it", async () => {
    const found = await signIns.discover(ANA, signal);
    if (!("server" in found)) throw new Error(found.status);
    phone.person = () => Promise.resolve(undefined);
    expect(await signIns.signIn(found.server, ANA)).toEqual({ kind: "closed" });
    phone.person = (url) => Promise.resolve(aurora.refuseAt(url, "access_denied"));
    expect(await signIns.signIn(found.server, ANA)).toEqual({ kind: "closed" });
    expect(phone.held.size).toBe(0);
    expect(phone.stored.has("pending")).toBe(false);
    expect(signIns.getState().signIns).toEqual([]);
  });

  it("does not take somebody else's answer", async () => {
    const found = await signIns.discover(ANA, signal);
    if (!("server" in found)) throw new Error(found.status);
    phone.person = () => Promise.resolve("com.example.muu:/oauth/callback?code=x&state=y&iss=z");
    expect(await signIns.signIn(found.server, ANA)).toMatchObject({ kind: "failed" });
    expect(aurora.log.some(({ path }) => path === "/oauth/token")).toBe(false);
    expect(phone.held.size).toBe(0);
  });

  it("registers again when the server forgot this app", async () => {
    await enter();
    const found = await signIns.discover("otra@aurora.example.com", signal);
    if (!("server" in found)) throw new Error(found.status);
    phone.person = (url) => {
      const back = aurora.signInAt(url, "otra@aurora.example.com");
      aurora.forgetClients();
      return Promise.resolve(back);
    };
    expect(await signIns.signIn(found.server, "otra@aurora.example.com")).toEqual({
      kind: "failed",
      problem: { code: "client_unknown", reason: undefined },
    });
    expect(await enter("otra@aurora.example.com")).toMatchObject({ kind: "done" });
  });

  it("goes on after the system closed the app behind the browser", async () => {
    const found = await signIns.discover(ANA, signal);
    if (!("server" in found)) throw new Error(found.status);
    let url = "";
    phone.person = (page) => {
      url = page;
      return new Promise(() => undefined);
    };
    void signIns.signIn(found.server, ANA);
    while (url === "") await new Promise((resolve) => setTimeout(resolve, 5));

    const again = new SignIns(phone);
    await again.load();
    expect(await again.resume("com.example.muu:/oauth/callback?code=1&state=old&iss=x")).toBeUndefined();
    const back = aurora.signInAt(url, ANA);
    const both = await Promise.all([again.resume(back), again.resume(back)]);
    expect(both).toEqual([expect.objectContaining({ kind: "done" }), undefined]);
    expect((await openMail(again)).getState().accounts).toHaveLength(1);
    // The same answer, delivered twice, is not a second sign-in.
    expect(await again.resume(back)).toBeUndefined();
  });

  it("forgets one that nobody finished", async () => {
    const found = await signIns.discover(ANA, signal);
    if (!("server" in found)) throw new Error(found.status);
    phone.person = () => new Promise(() => undefined);
    void signIns.signIn(found.server, ANA);
    while (phone.pages.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(phone.held.size).toBe(1);
    const later = new SignIns(Object.assign(Object.create(phone) as TestPhone, { now: () => Date.now() + 3_600_000 }));
    await later.load();
    expect(phone.held.size).toBe(0);
    expect(phone.stored.has("pending")).toBe(false);
  });
});

describe("a session that ended", () => {
  it("is told apart from being offline", async () => {
    await enter();
    phone.online = false;
    const store = await openMail();
    expect(store.getState()).toMatchObject({ ready: true });
    expect(Object.values(store.getState().trouble)).toEqual([{ kind: "unreachable", error: "network" }]);
    expect(signIns.getState().signIns[0]?.ended).toBeUndefined();
    phone.online = true;
    await store.reopen();
    expect(store.getState().trouble).toEqual({});
    expect(store.getState().list.rows.length).toBeGreaterThan(0);
    store.close();
  });

  it("asks to enter again when the server ended it, and erases nothing it was not told to", async () => {
    await enter();
    const store = await openMail();
    aurora.endSessions("idle_expired", false);
    await store.refresh();
    const [ended] = signIns.getState().signIns;
    expect(ended).toMatchObject({ login: ANA, ended: { reason: "idle_expired", wipe: false, erased: false } });
    expect(ended?.accounts).toHaveLength(1);
    expect(phone.held.size).toBe(1);
    expect(phone.stored.has(`tokens.${ended?.id ?? ""}`)).toBe(true);

    // Entering again takes its place, with a new key, and leaves nothing of the old.
    const before = ended?.id ?? "";
    expect(await enter()).toMatchObject({ kind: "done" });
    await signIns.sayGoodbye();
    const now = signIns.getState().signIns;
    expect(now).toHaveLength(1);
    expect(now[0]?.ended).toBeUndefined();
    expect(JSON.stringify([...phone.stored])).not.toContain(before);
    expect([...phone.held.keys()]).toEqual([now[0]?.id]);
    store.close();
  });

  it("goes on asking whether to erase, and obeys an order that came later", async () => {
    await enter();
    const store = await openMail();
    aurora.endSessions("password_changed", false);
    await store.refresh();
    store.close();
    const start = async (hours = 0): Promise<SignIns> => {
      const at = new SignIns(
        Object.assign(Object.create(phone) as TestPhone, { now: () => aurora.now + hours * 3_600_000 }),
      );
      await at.load();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return at;
    };
    const asked = (): number => aurora.log.filter(({ path }) => path === "/.well-known/jmap").length;

    const before = asked();
    const again = await start();
    expect(asked()).toBe(before + 1);
    expect(again.getState().signIns[0]?.ended).toMatchObject({ reason: "password_changed", wipe: false });
    expect(phone.held.size).toBe(1);
    // Not at every return to the front.
    await again.askAboutEnded();
    expect(asked()).toBe(before + 1);

    aurora.endSessions("user_revoked", true);
    const later = await start(2);
    expect(later.getState().signIns[0]?.ended).toEqual({ reason: "user_revoked", wipe: true, erased: true });
    expect(phone.held.size).toBe(0);
  });

  it("stops asking a server that does not know the session any more, and erases nothing", async () => {
    await enter();
    const store = await openMail();
    aurora.endSessions("password_changed", false);
    await store.refresh();
    store.close();
    aurora.sessions.clear();
    const again = new SignIns(phone);
    await again.load();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(again.getState().signIns[0]?.ended).toMatchObject({ reason: "password_changed", forgotten: true, erased: false });
    expect(phone.held.size).toBe(1);
  });

  it("erases when it is told to, and says so only after looking", async () => {
    await enter();
    const store = await openMail();
    aurora.endSessions("user_revoked", true);
    const states: unknown[] = [];
    signIns.subscribe(() => states.push(signIns.getState().signIns[0]?.ended));
    await store.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(states).toEqual([
      { reason: "user_revoked", wipe: true, erased: false },
      { reason: "user_revoked", wipe: true, erased: true },
    ]);
    expect(phone.held.size).toBe(0);
    expect([...phone.stored.keys()].some((name) => name.startsWith("tokens."))).toBe(false);
    store.close();
  });

  it("erases what was being written with the rest, and nobody can write it again", async () => {
    await enter();
    const { id } = signIns.getState().signIns[0] ?? { id: "" };
    const { draft } = newMessage({
      account: { server: aurora.issuer, signInId: id, accountId: "a1" },
      id: "d1", now: 0, newId: () => "f1", identities: [], ownAddresses: [], signature: undefined,
    });
    await phone.drafts.save(draft);
    await phone.drafts.setSignature(id, "a1", "Ana");
    expect(phone.writing.held.size).toBe(2);
    await signIns.end(id, { reason: "user_revoked", wipe: true });
    expect(signIns.getState().signIns[0]?.ended?.erased).toBe(true);
    expect(phone.writing.held.size).toBe(0);
    await expect(phone.drafts.save(draft)).rejects.toThrow();
    expect(phone.writing.held.size).toBe(0);
  });

  it("keeps what was being written when the same person enters again", async () => {
    await enter();
    const { id } = signIns.getState().signIns[0] ?? { id: "" };
    const { draft } = newMessage({
      account: { server: aurora.issuer, signInId: id, accountId: "a1" },
      id: "d1", now: 0, newId: () => "f1", identities: [], ownAddresses: [], signature: undefined,
    });
    await phone.drafts.save({ ...draft, subject: "Sin terminar" });
    await signIns.end(id, { reason: "password_changed", wipe: false });
    expect(phone.writing.held.size).toBe(1);
    // Closed right after the new sign-in takes the place of the old one, the next
    // start erases what belongs to nobody. By then it has to belong to this one.
    const folders: string[][] = [];
    const set = phone.vault.set.bind(phone.vault);
    jest.spyOn(phone.vault, "set").mockImplementation(async (name, value) => {
      if (name === "signins") folders.push(await phone.writing.list(""));
      return set(name, value);
    });
    await enter();
    expect(folders[0]).toEqual([safe(id), safe(signIns.getState().signIns[0]?.id ?? "")]);
    const again = signIns.getState().signIns[0]?.id ?? "";
    expect(again).not.toBe(id);
    expect(await phone.drafts.load([again])).toMatchObject([{ subject: "Sin terminar", account: { signInId: again } }]);
    expect(await phone.writing.list("")).toEqual([safe(again)]);
  });

  it("erases the files of its mail with the rest, and does not say so if they are still there", async () => {
    await enter();
    const store = await openMail();
    const { id } = signIns.getState().signIns[0]!;
    const mine = `${safe(id)}/blob/planta.pdf`;
    const other = "another/blob/a.pdf";
    for (const path of [mine, other]) await phone.files.write(path, new Uint8Array(3), false);
    phone.files.stuck = true;
    aurora.endSessions("user_revoked", true);
    await store.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signIns.getState().signIns[0]?.ended?.erased).toBe(false);

    phone.files.stuck = false;
    await signIns.end(id, { reason: "user_revoked", wipe: true });
    expect(signIns.getState().signIns[0]?.ended?.erased).toBe(true);
    expect(phone.files.paths()).toEqual([other]);
    // A download that was on its way does not bring them back.
    await expect(phone.files.write(mine, new Uint8Array(3), true)).rejects.toThrow();
    store.close();
  });

  it("starts without the files of the last time", async () => {
    await phone.files.write("s1/blob/planta.pdf", new Uint8Array(3), false);
    await new SignIns(phone).load();
    expect(phone.files.paths()).toEqual([]);
  });

  it("finishes at the next start an erasure that could not be done", async () => {
    await enter();
    const store = await openMail();
    aurora.endSessions("user_revoked", true);
    const erase = jest.spyOn(phone.keys, "erase").mockRejectedValue(new Error("busy"));
    await store.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signIns.getState().signIns[0]?.ended?.erased).toBe(false);
    erase.mockRestore();
    const again = new SignIns(phone);
    await again.load();
    expect(again.getState().signIns[0]?.ended?.erased).toBe(true);
    expect(phone.held.size).toBe(0);
    store.close();
  });

  it("a suspended mailbox is not an ended session", async () => {
    await enter();
    aurora.blocked = "suspended";
    const store = await openMail();
    expect(quiet.blocked).toHaveBeenCalledWith("suspended");
    expect(signIns.getState().signIns[0]?.ended).toBeUndefined();
    store.close();
  });

  it("asks to enter again when the key did not come with the phone", async () => {
    await enter();
    phone.held.clear();
    const store = await openMail();
    expect(signIns.getState().signIns[0]?.ended).toMatchObject({ reason: "key_lost", wipe: false });
    store.close();
  });
});

describe("renewing a session", () => {
  // And a little, because the two clocks did not start together.
  const HOUR = 3_601_000;
  const refreshes = (): number =>
    aurora.log.filter(({ path, body }) => path === "/oauth/token" && body.includes("grant_type=refresh_token")).length;
  const now = (at: () => number): SignIns => new SignIns(Object.assign(Object.create(phone) as TestPhone, { now: at }));
  const tokensOf = (id: string): string => phone.stored.get(`tokens.${id}`) ?? "";

  /** Signed in, with both clocks in the test's hands. */
  async function atWork(): Promise<{ at: SignIns; store: MailStore; id: string }> {
    await enter();
    const at = now(() => aurora.now);
    await at.load();
    const store = await openMail(at);
    return { at, store, id: at.getState().signIns[0]?.id ?? "" };
  }

  it("goes on for days without anybody entering again, one renewal at a time", async () => {
    const { at, store, id } = await atWork();
    for (let hour = 1; hour <= 5; hour += 1) {
      aurora.now += HOUR;
      const before = tokensOf(id);
      await Promise.all([store.refresh(), store.refresh(), store.show({ kind: "starred" }, true)]);
      expect(tokensOf(id)).not.toBe(before);
      expect(store.getState().list.error).toBeUndefined();
    }
    // One accepted for each hour, and the nonce asked for before it.
    expect(refreshes()).toBe(10);
    expect(at.getState().signIns[0]?.ended).toBeUndefined();
    store.close();
  });

  it("does not renew what nobody uses, and does it a little early when in use", async () => {
    const { store } = await atWork();
    aurora.now += HOUR / 2;
    await store.refresh();
    expect(refreshes()).toBe(0);
    aurora.now += HOUR / 2 - 60_000;
    expect(refreshes()).toBe(0);
    await store.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(refreshes()).toBe(2);
    store.close();
  });

  it("stores the new tokens before using them, and does not use what it could not store", async () => {
    const { at, store, id } = await atWork();
    aurora.now += HOUR;
    const before = tokensOf(id);
    const set = jest.spyOn(phone.vault, "set").mockRejectedValue(new Error("full"));
    aurora.log.length = 0;
    await store.refresh();
    expect(aurora.log.some(({ path }) => path === "/jmap/api")).toBe(false);
    expect(tokensOf(id)).toBe(before);
    set.mockRestore();
    // The same refresh token again: the server takes it for the lost answer it was.
    await store.refresh();
    expect(at.getState().signIns[0]?.ended).toBeUndefined();
    expect(store.getState().list.error).toBeUndefined();
    store.close();
  });

  it.each([
    ["no network", () => Promise.reject(new TypeError("offline"))],
    ["503", () => new Response("{}", { status: 503 })],
    ["429", () => new Response("{}", { status: 429, headers: { "Retry-After": "600" } })],
    ["500", () => new Response("oops", { status: 500 })],
    ["dpop_invalid, again and again", () => new Response(JSON.stringify({ error: "invalid_dpop_proof", muu_code: "dpop_invalid" }), { status: 400 })],
    ["something new", () => new Response(JSON.stringify({ error: "a_new_one" }), { status: 400 })],
  ])("keeps the session, its key and its tokens on %s", async (_name, answer) => {
    const { at, store, id } = await atWork();
    aurora.now += HOUR;
    const before = tokensOf(id);
    for (let i = 0; i < 40; i += 1) aurora.interrupt.push({ path: "/oauth/token", answer });
    await store.refresh();
    expect(store.getState().list.error).toBeDefined();
    expect(at.getState().signIns[0]?.ended).toBeUndefined();
    expect(phone.held.has(id)).toBe(true);
    expect(tokensOf(id)).toBe(before);
    aurora.interrupt.length = 0;
    await store.refresh();
    expect(store.getState().list.error).toBeUndefined();
    store.close();
  });

  it("uses the token there is while it lasts, when renewing early did not work", async () => {
    const { store } = await atWork();
    aurora.now += HOUR - 60_000;
    for (let i = 0; i < 40; i += 1) aurora.interrupt.push({ path: "/oauth/token", answer: () => new Response("{}", { status: 503 }) });
    await store.refresh();
    expect(store.getState().list.error).toBeUndefined();
    store.close();
  });

  it("ends the session on invalid_grant, and erases if that answer says so", async () => {
    const { at, store, id } = await atWork();
    aurora.now += HOUR;
    aurora.endSessions("user_revoked", true);
    await store.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(at.getState().signIns[0]?.ended).toEqual({ reason: "user_revoked", wipe: true, erased: true });
    expect(phone.held.has(id)).toBe(false);
    store.close();
  });

  it("takes a suspended mailbox for what it is", async () => {
    const { at, store } = await atWork();
    aurora.now += HOUR;
    aurora.blocked = "suspended";
    await store.refresh();
    expect(quiet.blocked).toHaveBeenCalledWith("suspended");
    expect(at.getState().signIns[0]?.ended).toBeUndefined();
    store.close();
  });

  it("registers again when the server forgot the app, and the session goes on", async () => {
    const { at, store } = await atWork();
    aurora.now += HOUR;
    aurora.forgetClients();
    await store.refresh();
    expect(store.getState().list.error).toBeUndefined();
    expect(at.getState().signIns[0]?.ended).toBeUndefined();
    store.close();
  });
});

describe("removing an account from this phone", () => {
  it("leaves nothing of it, and the others as they were", async () => {
    await enter();
    await enter("ana@litoral.example.com", litoral);
    const [first, second] = signIns.getState().signIns;
    expect(await signIns.remove(first!.id)).toBe(true);
    await signIns.sayGoodbye();
    expect(signIns.getState().signIns).toEqual([second]);
    expect([...phone.held.keys()]).toEqual([second!.id]);
    const kept = JSON.stringify([...phone.stored]);
    expect(kept).not.toContain(first!.id);
    expect(kept).not.toContain(ANA);
  });

  it("counts deleting the app as removing them all, where the keychain outlives it", async () => {
    await enter();
    const again = new SignIns(Object.assign(Object.create(phone) as TestPhone, { isNewInstall: () => true }));
    await again.load();
    await again.sayGoodbye();
    expect(again.getState()).toEqual({ loaded: true, signIns: [] });
    expect(phone.held.size).toBe(0);
    expect([...aurora.sessions.values()][0]?.over?.reason).toBe("user_signed_out");
  });

  it("does not claim what it could not check", async () => {
    await enter();
    jest.spyOn(phone.keys, "erase").mockResolvedValue();
    expect(await signIns.remove(signIns.getState().signIns[0]!.id)).toBe(false);
  });

  it("works without a connection, and tells the server when there is one", async () => {
    await enter();
    phone.online = false;
    expect(await signIns.remove(signIns.getState().signIns[0]!.id)).toBe(true);
    expect(phone.held.size).toBe(0);
    expect([...aurora.sessions.values()][0]?.over).toBeUndefined();

    phone.online = true;
    const later = new SignIns(phone);
    await later.load();
    await later.sayGoodbye();
    expect([...aurora.sessions.values()][0]?.over).toEqual({ reason: "user_signed_out", wipe: false });
    expect([...phone.stored.keys()]).toEqual(["client.correo.aurora.example.com", "signins"]);
  });
});

describe("telling what went wrong", () => {
  it("knows a certificate from a missing network", () => {
    const wrap = (message: string): TypeError =>
      new TypeError("The server could not be reached.", { cause: new Error(message) });
    for (const message of [
      "fetch failed: java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.",
      "fetch failed: Hostname mail.example.com not verified:",
      "fetch failed: Chain validation failed",
      "fetch failed: The certificate for this server is invalid.",
      "fetch failed: An SSL error has occurred",
    ]) {
      expect(problemOf(wrap(message)).code).toBe("insecure");
    }
    expect(isInsecure(wrap("fetch failed: Unable to resolve host"))).toBe(false);
    expect(problemOf(wrap("fetch failed: Unable to resolve host")).code).toBe("offline");
  });

  it("stops at a server whose certificate is wrong, and only if somebody named it", async () => {
    const bad = (hosts: RegExp): SignIns =>
      new SignIns(
        Object.assign(Object.create(phone) as TestPhone, {
          fetchImpl: (input: string) =>
            hosts.test(input)
              ? Promise.reject(new TypeError("x", { cause: new Error("Trust anchor not found: certificate") }))
              : Promise.resolve(
                  new Response(null, { status: 302, headers: { Location: "https://mail.norte.example.com/.well-known/jmap" } }),
                ),
        }),
      );
    expect(await bad(/mail\./).discover("a@norte.example.com", signal)).toMatchObject({
      status: "insecure",
      host: "mail.norte.example.com",
    });
    expect(await bad(/./).discover("a@norte.example.com", signal)).toMatchObject({ status: "none" });
  });
});
