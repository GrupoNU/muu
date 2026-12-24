import { EXPIRED_HERE } from "@muu/core/signin/deviceFetch";
import type { FakeMuu } from "@muu/core/testing/fakeMuu";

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

async function openMail(at = signIns): Promise<MailStore> {
  const store = new MailStore();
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
    expect(await again.resume(back)).toMatchObject({ kind: "done" });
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

  it("after its hour asks to enter again, erasing nothing it was not told to", async () => {
    await enter();
    const store = await openMail();
    aurora.now += 3_601_000;
    await store.refresh();
    const [ended] = signIns.getState().signIns;
    expect(ended).toMatchObject({ login: ANA, ended: { reason: "idle_expired", wipe: false, erased: false } });
    expect(ended?.accounts).toHaveLength(1);

    // Entering again takes its place, with a new key, and leaves nothing of the old.
    const before = ended?.id ?? "";
    expect(await enter()).toMatchObject({ kind: "done" });
    const now = signIns.getState().signIns;
    expect(now).toHaveLength(1);
    expect(now[0]?.ended).toBeUndefined();
    expect(JSON.stringify([...phone.stored])).not.toContain(before);
    expect([...phone.held.keys()]).toEqual([now[0]?.id]);
    store.close();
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

  it("can be renewed by whatever takes the place of entering again", async () => {
    await enter();
    const renewing = new SignIns(phone, () => Promise.resolve(undefined));
    await renewing.load();
    const [item] = renewing.getState().signIns;
    aurora.interrupt.push({
      path: "/.well-known/jmap",
      answer: () => new Response(JSON.stringify({ code: "tokenExpired" }), { status: 401 }),
    });
    const { fetchImpl } = renewing.connection(item!, quiet);
    await expect(fetchImpl("https://correo.aurora.example.com/.well-known/jmap")).rejects.toThrow();
    expect(renewing.getState().signIns[0]?.ended).toMatchObject({ reason: EXPIRED_HERE, wipe: false });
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

describe("removing an account from this phone", () => {
  it("leaves nothing of it, and the others as they were", async () => {
    await enter();
    await enter("ana@litoral.example.com", litoral);
    const [first, second] = signIns.getState().signIns;
    expect(await signIns.remove(first!.id)).toBe(true);
    expect(signIns.getState().signIns).toEqual([second]);
    expect([...phone.held.keys()]).toEqual([second!.id]);
    const kept = JSON.stringify([...phone.stored]);
    expect(kept).not.toContain(first!.id);
    expect(kept).not.toContain(ANA);
  });

  it("does not claim what it could not check", async () => {
    await enter();
    jest.spyOn(phone.keys, "erase").mockResolvedValue();
    expect(await signIns.remove(signIns.getState().signIns[0]!.id)).toBe(false);
  });

  it("works without a connection", async () => {
    await enter();
    phone.online = false;
    expect(await signIns.remove(signIns.getState().signIns[0]!.id)).toBe(true);
    expect(phone.held.size).toBe(0);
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
