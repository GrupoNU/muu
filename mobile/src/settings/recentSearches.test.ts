import type { AccountRef } from "../state/accounts";
import { inMemory, RecentSearches, type PrivatePlace } from "./recentSearches";

const ref = (signInId: string, accountId = "a"): AccountRef => ({ server: "https://mail.example.com", signInId, accountId });
const [ONE, TWO] = [ref("one"), ref("two")];
const settle = (): Promise<void> => new Promise((go) => { setTimeout(go, 0); });

async function open(place: PrivatePlace = inMemory()): Promise<{ recent: RecentSearches; place: PrivatePlace }> {
  const recent = new RecentSearches(place);
  await settle();
  return { recent, place };
}

describe("the last searches", () => {
  it("are of each account, the newest first, and there the next time", async () => {
    const { recent, place } = await open();
    recent.add([ONE], "casa");
    recent.add([ONE], "contrato");
    recent.add([ONE], "casa");
    recent.add([TWO], "semillas");
    await settle();
    expect([recent.of([ONE]), recent.of([TWO])]).toEqual([["casa", "contrato"], ["semillas"]]);
    expect((await open(place)).recent.of([ONE])).toEqual(["casa", "contrato"]);
    expect(recent.of([ONE, TWO])).toEqual(["casa", "semillas", "contrato"]);
    expect(recent.of([ref("one", "b")])).toEqual([]);
  });

  it("go with the sign-in, and with nothing else of it left", async () => {
    const { recent, place } = await open();
    recent.add([ONE, TWO], "casa");
    recent.keepOnly(["two"]);
    await settle();
    expect(recent.of([ONE])).toEqual([]);
    expect(await place.read()).not.toContain("one");
    recent.keepOnly([]);
    await settle();
    expect(await place.read()).toBeNull();
  });

  it("are cleared of one account", async () => {
    const { recent } = await open();
    recent.add([ONE, TWO], "casa");
    recent.clear([ONE]);
    await settle();
    expect([recent.of([ONE]), recent.of([TWO])]).toEqual([[], ["casa"]]);
  });

  it("wait for what was there before they are read", async () => {
    const place = inMemory();
    const first = await open(place);
    first.recent.add([ONE], "casa");
    await settle();
    const second = new RecentSearches(place);
    second.add([ONE], "patio");
    second.keepOnly(["one"]);
    await settle();
    expect(second.of([ONE])).toEqual(["patio", "casa"]);
  });

  it("are erased whole when they cannot be read, and go on in memory when they cannot be written", async () => {
    const erase = jest.fn(() => Promise.resolve());
    const { recent } = await open({ read: () => Promise.reject(new Error("no key")), write: () => Promise.reject(new Error("full")), erase });
    expect(erase).toHaveBeenCalled();
    recent.add([ONE], "casa");
    recent.add([ONE], "patio");
    await settle();
    expect(recent.of([ONE])).toEqual(["patio", "casa"]);
    expect((await open(inMemory("not json"))).recent.of([ONE])).toEqual([]);
  });
});
