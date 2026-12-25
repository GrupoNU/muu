import type { FakeMuu } from "@muu/core/testing/fakeMuu";

import { MailStore } from "../state/mailStore";
import { companyMuu, TestPhone } from "../test/phone";
import { SignIns } from "./signIns";

/** The sign-ins with the folders of their mail (docs/specs/L2-mobile-store.md §6). */

const ANA = "ana@aurora.example.com";
const quiet = { blocked: jest.fn(), clock: jest.fn() };

let muu: FakeMuu;
let phone: TestPhone;
let signIns: SignIns;

beforeEach(async () => {
  muu = companyMuu(0);
  phone = new TestPhone(muu);
  await restart();
});

async function restart(): Promise<void> {
  signIns = new SignIns(phone);
  await signIns.load();
}

async function enter(): Promise<void> {
  const found = await signIns.discover(ANA, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  phone.person = (url) => Promise.resolve(muu.signInAt(url, ANA));
  expect(await signIns.signIn(found.server, ANA)).toMatchObject({ kind: "done" });
}

const openMail = async (): Promise<void> => {
  await new MailStore().start(signIns.getState().signIns.map((item) => signIns.connection(item, quiet)));
  // The keeper does one thing at a time: this waits for what the session told it.
  await signIns.keeper?.asides();
};

const only = (): { readonly id: string; readonly store: string } => {
  const [item] = signIns.getState().signIns;
  return { id: item?.id ?? "", store: item?.store ?? "" };
};

/** Ana's mail on the phone, and a letter that did not leave. */
async function writing(): Promise<{ readonly id: string; readonly store: string }> {
  await enter();
  await openMail();
  const { id, store } = only();
  const [account] = phone.stores.held.get(store)?.accounts ?? [];
  expect(account?.address).toBe(ANA);
  phone.stores.plant(store, account?.id ?? "");
  return { id, store };
}

it("gives each sign-in a store, that is there on the next start", async () => {
  const { store } = await writing();
  await restart();
  expect(only().store).toBe(store);
  expect([...phone.stores.held.keys()]).toEqual([store]);
});

it("gives one to a sign-in from before there were any", async () => {
  await enter();
  const [name, text] = [...phone.stored].find(([key]) => key.startsWith("signin.")) ?? ["", "{}"];
  const { store: _store, validAt: _validAt, ...before } = JSON.parse(text) as Record<string, unknown>;
  phone.stored.set(name, JSON.stringify(before));
  phone.stores.held.clear();
  await restart();
  expect(phone.stores.held.has(only().store)).toBe(true);
});

it("goes on without one when the phone cannot make it", async () => {
  phone.stores.failing.add("create");
  await enter();
  expect(only().store).toBe("");
  await openMail();
  expect(signIns.getState().signIns[0]?.accounts[0]?.name).toBe("Aurora Arquitectura");
});

describe("an order to erase", () => {
  it("removing the account leaves nothing, and no order behind", async () => {
    const { id } = await writing();
    expect(await signIns.remove(id)).toBe(true);
    expect(phone.stores.held.size + phone.stores.aside.size + phone.stores.keys.size + phone.stores.ordered.size).toBe(0);
  });

  it("from the server, is on the disk before the record says anything", async () => {
    const { id } = await writing();
    let recordAtOrder: string | undefined;
    const order = phone.stores.order;
    phone.stores.order = (...what) => {
      recordAtOrder = phone.stored.get(`signin.${id}`);
      return order(...what);
    };
    await signIns.end(id, { reason: "user_revoked", wipe: true });
    expect(JSON.parse(recordAtOrder ?? "{}")).not.toHaveProperty("ended");
    expect(signIns.getState().signIns[0]?.ended).toMatchObject({ wipe: true, erased: true });
    expect(phone.stores.writing()).toEqual([]);
    expect(phone.stores.ordered.size).toBe(0);
  });

  it("is not said to be done while something is left, and ends on another start", async () => {
    const { id } = await writing();
    phone.stores.stuck = true;
    await signIns.end(id, { reason: "user_revoked", wipe: true });
    expect(signIns.getState().signIns[0]?.ended).toMatchObject({ erased: false });
    await restart();
    expect(signIns.getState().signIns[0]?.ended).toMatchObject({ erased: false });
    phone.stores.stuck = false;
    await restart();
    expect(signIns.getState().signIns[0]?.ended).toMatchObject({ erased: true });
    expect(phone.stores.ordered.size).toBe(0);
  });

  // What a power cut leaves: the hardware key went at once, and the record is as it was.
  it.each(["removed", "wipe"] as const)("%s, and cut after the key was gone, does not come back", async (reason) => {
    const { store } = await writing();
    await phone.stores.order(reason, [store], []);
    phone.stores.keys.delete(store);
    await restart();
    expect(phone.stores.writing()).toEqual([]);
    expect(phone.stores.ordered.size).toBe(0);
    expect([...phone.held.keys()]).toEqual([]);
    expect([...phone.stored.keys()].filter((name) => name.startsWith("tokens."))).toEqual([]);
    expect(signIns.getState().signIns.map(({ ended }) => ended?.erased)).toEqual(reason === "removed" ? [] : [true]);
  });

  it("is obeyed also when it cannot be written down", async () => {
    const { id } = await writing();
    phone.stores.failing.add("order");
    expect(await signIns.remove(id)).toBe(true);
    expect(phone.stores.writing()).toEqual([]);
  });
});

describe("without an order, what somebody was writing stays", () => {
  it("when the session ended", async () => {
    const { id, store } = await writing();
    await signIns.end(id, { reason: "password_changed", wipe: false });
    await restart();
    expect(phone.stores.writing()).toEqual([expect.stringContaining(`${store}/`)]);
  });

  it("when the vault lost its records, and answers that there are none", async () => {
    const { store } = await writing();
    phone.stored.clear();
    await restart();
    expect(signIns.getState().signIns).toEqual([]);
    expect(phone.stores.writing()).toEqual([expect.stringMatching(/^aside:/)]);
    expect(phone.stores.keys.has(store)).toBe(true);
  });

  it("when the vault fails", async () => {
    const { store } = await writing();
    const works = { ...phone.vault };
    Object.assign(phone.vault, { get: () => Promise.reject(new Error("the Keystore is busy")) });
    await expect(restart()).rejects.toThrow();
    Object.assign(phone.vault, works);
    expect(phone.stores.writing()).toEqual([expect.stringContaining(`${store}/`)]);
    await restart();
    expect(only().store).toBe(store);
  });

  it("when the same person enters again", async () => {
    const { id, store } = await writing();
    await signIns.end(id, { reason: "password_changed", wipe: false });
    await enter();
    expect(only().store).not.toBe(store);
    expect(phone.stores.writing()).toEqual([expect.stringMatching(/^aside:/)]);
    await openMail();
    const [aside] = (await signIns.keeper?.asides()) ?? [];
    expect(await signIns.keeper?.mayOpen(aside?.name ?? "")).toBe(true);
  });

  it("when the server lists no account, and an order that comes later reaches it", async () => {
    const { id } = await writing();
    let now = Date.now();
    Object.assign(phone, { now: () => now });
    await signIns.keeper?.listed(id, []);
    now += 61_000;
    await signIns.keeper?.listed(id, []);
    expect(phone.stores.writing()).toEqual([expect.stringMatching(/^aside:/)]);
    await signIns.end(id, { reason: "user_revoked", wipe: true });
    expect(phone.stores.writing()).toEqual([]);
  });
});
