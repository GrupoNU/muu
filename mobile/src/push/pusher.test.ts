import { SignIns } from "../accounts/signIns";
import { PhoneMail } from "../mail/phoneMail";
import { PhoneSettingsStore } from "../settings/phoneSettings";
import type { Account } from "../state/accounts";
import { MailPhone } from "../test/phone";
import { APP, pushWorld, RELAY, type FakeNative, type FakeRelay, type PushDesk, type PushServer } from "../test/push";
import { Notices } from "./notices";
import type { NoticesPhone } from "./pusher";

const ANA = "ana@example.com";
const DAY = 86_400_000;

class NoticedPhone extends MailPhone {
  notices: NoticesPhone | undefined;
}

let world: ReturnType<typeof pushWorld>;
let server: PushServer;
let desk: PushDesk;
let relay: FakeRelay;
let native: FakeNative;
let phone: NoticedPhone;
let signIns: SignIns;
let mail: PhoneMail;
let notices: Notices;
let leave: () => void = () => undefined;

const strings = (): never => {
  throw new Error("nothing is written here");
};
const eventually = async (check: () => void): Promise<void> => {
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
};
const account = (): Account => mail.store.getState().accounts[0]!;
const pusher = () => signIns.pusher!;
const status = () => pusher().getState().status[account().key];
/** Where the server sends to, by the name of the phone there. */
const sentTo = (): (string | undefined)[] => [...desk.made.values()].filter(({ state }) => state === "active").map(({ url }) => relay.registered.get(url)?.token);

/** The app is opened, and its server answers. */
async function open(): Promise<void> {
  signIns = new SignIns(phone);
  mail = new PhoneMail(signIns);
  await mail.load();
  leave = mail.use();
  notices = new Notices(mail, native, { strings, settings: new PhoneSettingsStore({ read: () => null, write: () => undefined }) });
  await eventually(() => {
    expect(mail.store.client(account().key)?.currentSession).toBeDefined();
    expect(mail.store.mailboxes(account().key).length).toBeGreaterThan(0);
  });
}
const close = (): void => {
  leave();
  mail.store.close();
};

async function enter(): Promise<void> {
  const first = new SignIns(phone);
  await first.load();
  const found = await first.discover(ANA, new AbortController().signal);
  if (found.status !== "found" && found.status !== "confirm") throw new Error(found.status);
  expect(await first.signIn(found.server, ANA)).toMatchObject({ kind: "done" });
}

beforeEach(async () => {
  world = pushWorld(3);
  ({ server, desk, relay, native } = world);
  phone = new NoticedPhone(world.muu, relay as never);
  phone.notices = { native, relay: RELAY, appId: APP };
  phone.person = (url) => Promise.resolve(world.muu.signInAt(url, ANA));
  await enter();
  await open();
});

afterEach(() => {
  close();
  phone.sealed.end();
});

it("does nothing until somebody says yes", async () => {
  await notices.tend(true);
  expect(native.name).toBeUndefined();
  expect(relay.registered.size).toBe(0);
  expect(desk.made.size).toBe(0);
  expect(notices.isOffered).toBe(true);
  await pusher().later();
  await notices.tend(true);
  expect(native.asked).toBe(0);
  expect(native.name).toBeUndefined();
  // Nor when an account leaves: asking to forget is asking too.
  await signIns.remove(account().ref.signInId);
  await notices.tend(true);
  await pusher().keepOnly([]);
  expect(native.forgotten).toBe(0);
});

it("goes from a yes to a phone that the server can reach, and says so", async () => {
  expect(await pusher().enable()).toBe(true);
  await notices.tend();
  expect(status()).toBe("on");
  expect(sentTo()).toEqual(["phone1"]);
  const [one] = desk.made.values();
  expect(one?.maps).toMatchObject({ emailPush: { a1: { filter: { inMailbox: server.data.folders[0]?.id }, urgency: "high" } } });
  expect([...relay.registered.values()]).toMatchObject([{ platform: "fcm", app: APP, vapidKey: "vapid1", slot: 0 }]);
  expect(JSON.parse([...native.made.values()][0]?.accounts ?? "")).toEqual([{ id: "a1", server: "https://mail.example.com", address: ANA, canWrite: true }]);
});

it("keeps no proof once the server took it, also when it was closed between the two", async () => {
  native.losesProof = true;
  await pusher().enable();
  await notices.tend();
  expect(status()).toBe("on");
  expect([...native.made.values()]).toMatchObject([{ code: "code P1" }]);
  native.losesProof = false;
  await notices.tend(true);
  expect([...native.made.values()]).toMatchObject([{ code: null, isProved: true }]);
  // One that somebody sends again reaches nobody: there is nothing to give to the server.
  native.tell("onVerification");
  await notices.tend(true);
  expect(desk.tried).toEqual(["create"]);
});

it("does not go on when the system says no", async () => {
  native.willAllow = false;
  expect(await pusher().enable()).toBe(false);
  await notices.tend(true);
  expect(native.name).toBeUndefined();
  expect(pusher().getState()).toMatchObject({ answer: "later", isAllowed: false });
});

it("asks for nothing more while all is well, also after the app is closed", async () => {
  await pusher().enable();
  await notices.tend();
  const { length } = server.requests;
  await notices.tend();
  expect(server.requests).toHaveLength(length);
  close();
  await open();
  await notices.tend(true);
  expect(desk.tried).toEqual(["create"]);
  expect(status()).toBe("on");
});

it("proves the next day what it could not prove today", async () => {
  const { prove } = desk;
  desk.prove = () => undefined;
  await pusher().enable();
  await notices.tend();
  expect(status()).toBe("starting");
  expect(sentTo()).toEqual([]);
  // It arrives with the app closed.
  const [one] = desk.made.values();
  close();
  prove(one!);
  await open();
  await notices.tend(true);
  expect(desk.tried).toEqual(["create"]);
  expect(sentTo()).toEqual(["phone1"]);
});

it("begins again when the proof never came", async () => {
  const { prove } = desk;
  desk.prove = () => undefined;
  await pusher().enable();
  await notices.tend();
  desk.prove = prove;
  phone.time += DAY;
  world.muu.now += DAY;
  await notices.tend(true);
  expect(desk.made.size).toBe(1);
  expect(native.made.size).toBe(1);
  expect(sentTo()).toEqual(["phone1"]);
  expect(relay.registered.size).toBe(1);
});

describe("another one takes its place", () => {
  beforeEach(async () => {
    await pusher().enable();
    await notices.tend();
  });

  const changes: Record<string, () => void> = {
    "when Google gives the phone another name": () => { native.name = "another"; },
    "a month after": () => { phone.time += 31 * DAY; world.muu.now += 31 * DAY; },
    "when the server has another key": () => { desk.rotate(); },
    "when the server does not have it any more": () => { desk.made.clear(); },
    "when the phone shows nothing of it any more": () => { native.made.values().next().value!.isBehind = true; },
    "when its keys are not on the phone any more": () => { native.made.clear(); },
  };
  it.each(Object.keys(changes))("%s, and nothing is left of the first", async (name) => {
    const before = [...native.made.keys()];
    changes[name]?.();
    await notices.tend(true);
    expect(status()).toBe("on");
    expect(desk.made.size).toBe(1);
    expect(sentTo()).toEqual([native.name]);
    expect([...native.made.keys()]).toHaveLength(1);
    // New keys each time: never the ones of before.
    expect([...native.made.keys()]).not.toEqual(before);
    expect(relay.registered.size).toBe(1);
    expect([...relay.registered.values()][0]?.vapidKey).toBe(desk.vapidKey);
  });

  it("without waiting for the next look when the phone shows nothing of it any more", async () => {
    await notices.tend();
    expect(desk.tried).toHaveLength(1);
    native.made.values().next().value!.isBehind = true;
    await notices.tend();
    await notices.tend();
    expect(desk.tried).toHaveLength(2);
  });

  it("only after a day of a server that cannot send to it", async () => {
    const [one] = desk.made.values();
    one!.state = "suspended";
    await notices.tend(true);
    expect(desk.tried).toHaveLength(1);
    phone.time += DAY + 1;
    world.muu.now += DAY + 1;
    await notices.tend(true);
    expect(desk.tried).toHaveLength(2);
    expect(sentTo()).toHaveLength(1);
  });

  it("and the first goes on until the other is proved", async () => {
    const before = [...native.made.keys()];
    native.name = "another";
    desk.prove = () => undefined;
    await notices.tend(true);
    expect(native.made.has(before[0]!)).toBe(true);
    expect([...desk.made.values()].map(({ state }) => state)).toEqual(["active", "pending"]);
  });
});

it("asks for the folders that the person chose, with the same subscription", async () => {
  await pusher().enable();
  await notices.tend();
  const [inbox, , , clients] = server.data.folders.map(({ id }) => id);
  await pusher().choose(account().key, [inbox!, clients!]);
  await notices.tend();
  expect(desk.tried).toHaveLength(1);
  expect([...desk.made.values()][0]?.maps).toMatchObject({ emailPush: { a1: { filter: { operator: "OR", conditions: [{ inMailbox: inbox }, { inMailbox: clients }] } } } });
});

it("leaves nothing anywhere when the person does not want them any more", async () => {
  await pusher().enable();
  await notices.tend();
  await pusher().choose(account().key, []);
  await notices.tend();
  expect(desk.made.size).toBe(0);
  expect(relay.registered.size).toBe(0);
  expect(native.made.size).toBe(0);
  expect(native.name).toBeUndefined();
  expect(native.cleared).toHaveLength(1);
  expect(status()).toBe("off");
});

it("is forgotten by whoever brings them another day, when it could not be now", async () => {
  await pusher().enable();
  await notices.tend();
  expect(native.described.size).toBe(1);
  native.forgets = false;
  native.isAllowedNow = false;
  await notices.tend();
  expect(native.name).toBeDefined();
  close();
  await open();
  native.forgets = true;
  await notices.tend();
  expect(native.name).toBeUndefined();
  const { forgotten } = native;
  await notices.tend();
  expect(native.forgotten).toBe(forgotten);
});

it("does the same when they turn them off in the settings of the phone", async () => {
  await pusher().enable();
  await notices.tend();
  native.isAllowedNow = false;
  await notices.tend();
  expect([desk.made.size, relay.registered.size, native.made.size]).toEqual([0, 0, 0]);
  // And back, without asking them again.
  native.isAllowedNow = true;
  await notices.tend();
  expect(sentTo()).toHaveLength(1);
});

it.each(["a server that sends none", "a server that does not send through this relay"])("works the same with %s", async (which) => {
  if (which.includes("none")) desk.isOff = true;
  else desk.hosts = ["other.example.net"];
  close();
  await open();
  await pusher().enable();
  await notices.tend(true);
  expect(notices.isOffered).toBe(false);
  expect(status()).toBe("noPush");
  expect(relay.registered.size).toBe(0);
  expect(native.made.size).toBe(0);
  // Its address is not in the settings of the phone for something that never comes.
  expect(native.described.size).toBe(0);
});

it.each(["none", "play-services"] as const)("works the same on a phone that cannot have them (%s)", async (obstacle) => {
  native.blocked = obstacle;
  close();
  await open();
  await pusher().enable();
  await notices.tend(true);
  expect(native.name).toBeUndefined();
  expect(pusher().getState().obstacle).toBe(obstacle);
});

it("tries again, and not at once, after a relay or a server that says no", async () => {
  await pusher().enable();
  relay.fault = () => 503;
  await notices.tend();
  expect(status()).toBe("failed");
  expect(native.made.size).toBe(0);
  relay.fault = () => undefined;
  desk.refusesSet = "rateLimit";
  await notices.tend(true);
  expect(status()).toBe("failed");
  // What it had registered for nothing is told to the relay.
  expect(relay.registered.size).toBe(0);
  desk.refusesSet = undefined;
  await notices.tend();
  expect(desk.tried).toHaveLength(1);
  phone.time += 10 * 60_000;
  world.muu.now += 10 * 60_000;
  await notices.tend();
  expect(status()).toBe("on");
});

describe("a sign-in that leaves", () => {
  beforeEach(async () => {
    await pusher().enable();
    await notices.tend();
  });
  const id = (): string => signIns.getState().signIns[0]!.id;

  it("takes its keys at once, and the relay hears of it", async () => {
    const mine = id();
    expect(await signIns.remove(mine)).toBe(true);
    expect([...new Set(native.erased)]).toEqual([mine]);
    expect(native.made.size).toBe(0);
    await eventually(() => {
      expect(relay.revoked).toHaveLength(1);
    });
    expect(phone.stored.get("push")).not.toContain(mine);
    expect(native.name).toBeUndefined();
  });

  it("without a connection tells the relay another day, without saying of whom", async () => {
    relay.fault = () => 0;
    await signIns.remove(id());
    expect(native.made.size).toBe(0);
    expect(relay.revoked).toHaveLength(0);
    expect(phone.stored.get("push")).not.toContain("example.com/|ana");
    expect(pusher().isWaiting).toBe(true);
    relay.fault = () => undefined;
    await notices.tend();
    expect(relay.revoked).toHaveLength(1);
    expect(pusher().isWaiting).toBe(false);
  });

  it.each([true, false])("because its server says so (wipe: %s)", async (wipe) => {
    const mine = id();
    native.made.values().next().value!.isRevoked = true;
    world.muu.endSessions("user_revoked", wipe);
    expect(await notices.ask()).toBe(true);
    await eventually(() => {
      expect(signIns.find(mine)?.ended).toMatchObject({ wipe });
      expect(native.erased).toEqual([mine]);
      expect(relay.revoked).toHaveLength(1);
    });
    // The notice that says so stays.
    expect(native.goingOn).toEqual([]);
  });

  it("but not because a notice says it", async () => {
    native.made.values().next().value!.isRevoked = true;
    expect(await notices.ask()).toBe(true);
    expect(signIns.find(id())?.ended).toBeUndefined();
    expect([...native.made.values()]).toMatchObject([{ isRevoked: false }]);
    // Nobody answers: it is asked another time.
    native.made.values().next().value!.isRevoked = true;
    phone.online = false;
    expect(await notices.ask()).toBe(false);
    expect(signIns.find(id())?.ended).toBeUndefined();
    expect([...native.made.values()]).toMatchObject([{ isRevoked: true }]);
  });

  it("does not come back with what was under way", async () => {
    const mine = id();
    native.name = "another";
    const tending = notices.tend(true);
    await signIns.remove(mine);
    await tending;
    await eventually(() => {
      expect(native.made.size).toBe(0);
      expect(relay.registered.size).toBe(0);
    });
    expect(phone.stored.get("push")).not.toContain(mine);
  });

  it("is not said to be gone while its keys may be there", async () => {
    native.isStuck = true;
    expect(await signIns.remove(id())).toBe(false);
  });
});

it("ends what is of a sign-in that is not here", async () => {
  await pusher().enable();
  await notices.tend();
  native.made.set("old", { signIn: "gone", accounts: "[]", code: null, isRevoked: false });
  await pusher().keepOnly(signIns.getState().signIns.map(({ id }) => id));
  expect(native.erased).toEqual(["gone"]);
  expect(native.made.size).toBe(1);
});

it("ends what a session that ended left halfway, when the app starts", async () => {
  await pusher().enable();
  await notices.tend();
  const mine = account().ref.signInId;
  // The session ends, and what is of its notices cannot be erased.
  native.leaves = true;
  world.muu.endSessions("password_changed", false);
  await signIns.check(mine);
  await eventually(() => {
    expect(native.erased).toEqual([mine]);
    expect(native.made.size).toBe(1);
  });
  close();
  native.leaves = false;
  signIns = new SignIns(phone);
  mail = new PhoneMail(signIns);
  await mail.load();
  leave = mail.use();
  notices = new Notices(mail, native, { strings, settings: new PhoneSettingsStore({ read: () => null, write: () => undefined }) });
  expect(signIns.find(mine)?.ended).toMatchObject({ wipe: false });
  await notices.tidy();
  expect(native.made.size).toBe(0);
  expect(phone.stored.get("push")).not.toContain(mine);
});

it("tells the phone what its button does, and when to look again", async () => {
  await pusher().enable();
  await notices.tend();
  expect(native.settings).toEqual(["archive", phone.time + 30 * DAY]);
});

it("is renewed on its day by the work that the phone does by itself, with no notice and no screen", async () => {
  await pusher().enable();
  await notices.tend();
  const [before] = [...desk.made.keys()];
  close();
  phone.time += 31 * DAY;
  // As RenewJob does: the app is not open, and nothing arrived.
  signIns = new SignIns(phone);
  mail = new PhoneMail(signIns);
  notices = new Notices(mail, native, { strings, settings: new PhoneSettingsStore({ read: () => null, write: () => undefined }) });
  await notices.work();
  expect([desk.made.size, desk.made.has(before!), sentTo(), native.made.size]).toEqual([1, false, ["phone1"], 1]);
  // And it has nothing to do for other 30 days.
  expect(native.settings).toEqual(["archive", phone.time + 30 * DAY]);
});

it("lets the subscription and the session of a phone that nobody uses end, and begins again when somebody comes back", async () => {
  await pusher().enable();
  await notices.tend();
  const [before] = [...desk.made.keys()];
  close();
  phone.time += 91 * DAY;
  native.isIdle = true;
  signIns = new SignIns(phone);
  mail = new PhoneMail(signIns);
  notices = new Notices(mail, native, { strings, settings: new PhoneSettingsStore({ read: () => null, write: () => undefined }) });
  const { requests } = server;
  const { length } = requests;
  expect(await notices.work()).toBe(false);
  expect([requests.length - length, [...desk.made.keys()]]).toEqual([0, [before]]);
  native.isIdle = false;
  await notices.work();
  expect(desk.made.has(before!)).toBe(false);
});

describe("on an iPhone", () => {
  let isInFront = true;
  beforeEach(async () => {
    isInFront = true;
    native.platform = () => "apns-sandbox";
    phone.notices = { native, relay: RELAY, appId: APP, isInFront: () => isInFront };
    close();
    await open();
    await pusher().enable();
  });

  it("is registered for Apple", async () => {
    await notices.tend();
    expect(status()).toBe("on");
    expect([...relay.registered.values()]).toMatchObject([{ platform: "apns-sandbox", app: APP }]);
  });

  it("makes no subscription with nobody looking: its proof would be on the screen", async () => {
    isInFront = false;
    await notices.tend();
    expect(status()).toBe("starting");
    expect([desk.tried, relay.registered.size]).toEqual([[], 0]);
    isInFront = true;
    await notices.tend();
    expect(status()).toBe("on");
    // One whose time came goes on until somebody opens the app.
    phone.time += 31 * DAY;
    world.muu.now += 31 * DAY;
    isInFront = false;
    await notices.tend(true);
    expect([status(), desk.tried.length, native.made.size]).toEqual(["on", 1, 1]);
    isInFront = true;
    await notices.tend(true);
    expect([status(), desk.tried.length, native.made.size]).toEqual(["on", 2, 1]);
  });

  it("asks for the app to be opened some days before they stop, and each renewal puts it off", async () => {
    const asked: number[] = [];
    native.remind = (at) => {
      asked.push(at);
      return Promise.resolve();
    };
    const start = phone.time;
    await notices.tend();
    await notices.tend();
    expect(asked).toEqual([start + 85 * DAY]);
    expect(pusher().getState().stopsAt).toBe(start + 90 * DAY);

    // Its day came with nobody looking: what the phone is about to say is not put off.
    const advance = (days: number): void => {
      phone.time += days * DAY;
      world.muu.now += days * DAY;
      relay.now += days * DAY;
    };
    advance(86);
    isInFront = false;
    await notices.tend(true);
    expect(asked).toHaveLength(1);
    // Somebody opened it, and it cannot be renewed now: again tomorrow.
    isInFront = true;
    relay.fault = () => 503;
    await notices.tend(true);
    expect(asked.slice(1)).toEqual([phone.time + DAY]);
    relay.fault = () => undefined;
    await notices.tend(true);
    expect(asked.slice(2)).toEqual([phone.time + 85 * DAY]);

    // And without any there is nothing to say, whoever leaves.
    await signIns.remove(account().ref.signInId);
    await eventually(() => { expect(asked.slice(3)).toEqual([0]); });
    expect(pusher().getState().stopsAt).toBeUndefined();
  });

  it("says nothing of it once they are turned off", async () => {
    const asked: number[] = [];
    native.remind = (at) => {
      asked.push(at);
      return Promise.resolve();
    };
    await notices.tend();
    native.isAllowedNow = false;
    await notices.tend();
    expect(asked.slice(1)).toEqual([0]);
  });

  it("loses the keys of a sign-in with the order to erase, and not after", async () => {
    await notices.tend();
    const did: string[] = [];
    native.hush = (id) => {
      did.push(`hush ${id}`);
      return Promise.resolve();
    };
    const { eraseSignIn } = native;
    native.eraseSignIn = (id) => {
      did.push(`erase ${id}`);
      return eraseSignIn(id);
    };
    const mine = account().ref.signInId;
    await signIns.remove(mine);
    expect(did.slice(0, 2)).toEqual([`hush ${mine}`, `erase ${mine}`]);
  });

  it("says how many are not read, once for each change", async () => {
    const told: string[] = [];
    native.unread = (_signIn, id, count) => {
      told.push(`${id} ${count}`);
      return Promise.resolve();
    };
    notices.follow();
    notices.follow();
    expect(told).toEqual([`${account().ref.accountId} 3`]);
    // A subscription that was just made knows nothing of it.
    await notices.tend();
    expect(told).toHaveLength(2);
  });
});
