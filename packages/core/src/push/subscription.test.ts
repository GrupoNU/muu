import { describe, expect, it } from "vitest";

import type { JmapInvocation } from "../api/jmap";
import { CAP_PUSH, CAP_VAPID, mapsOf, pushOfferOf, PushRefused, PushSubscriptions } from "./subscription";

const OURS = { emailpushDraft: 6, contentPolicy: "summary", pushHosts: ["relay.example.com"], maxSubscriptions: 2 };
const capabilities = (change: object = {}, vapid: object = { applicationServerKey: "BKey" }) => ({ capabilities: { [CAP_VAPID]: vapid, [CAP_PUSH]: { ...OURS, ...change } } });

/** A server that gives these answers, in order, and remembers what it was asked. */
function answering(...answers: readonly (readonly [string, object])[]) {
  const asked: { calls: readonly JmapInvocation[]; using: readonly string[] | undefined }[] = [];
  const subscriptions = new PushSubscriptions({
    call: (calls, using) => {
      const [name, args] = answers[asked.length] ?? ["error", {}];
      asked.push({ calls, using });
      return Promise.resolve({ methodResponses: [[name, args as Record<string, unknown>, "p"]], sessionState: "s7" });
    },
  });
  return { subscriptions, asked };
}

describe("what a server offers", () => {
  it("is read from its session", () => {
    expect(pushOfferOf(capabilities())).toEqual({ vapidKey: "BKey", hosts: ["relay.example.com"], tellsWho: true, most: 2 });
    expect(pushOfferOf(capabilities({ contentPolicy: "none" }))?.tellsWho).toBe(false);
  });

  it("is nothing without both halves, as for a session that has no right to it", () => {
    for (const session of [undefined, { capabilities: {} }, { capabilities: { [CAP_PUSH]: OURS } }, { capabilities: { [CAP_VAPID]: { applicationServerKey: "x" } } }, capabilities({}, { applicationServerKey: 7 })]) {
      expect(pushOfferOf(session)).toBeUndefined();
    }
  });

  it("does not fail with what makes no sense", () => {
    expect(pushOfferOf(capabilities({ pushHosts: [7, "a"], maxSubscriptions: "many" }))).toMatchObject({ hosts: ["a"], most: 1 });
  });
});

describe("what is asked for", () => {
  it("is who and what, and never the text", () => {
    expect(mapsOf([{ accountId: "a1", folders: ["b1"], inbox: "b1" }])).toEqual({
      emailPush: { a1: { filter: { inMailbox: "b1" }, properties: ["id", "threadId", "mailboxIds", "receivedAt", "from", "subject"], urgency: "high" } },
      emailCount: { a1: { mailboxId: "b1", property: "unreadEmails", urgency: "low" } },
      muuNotices: { a1: { kinds: null } },
    });
  });

  it("is the same in any order", () => {
    const one = { accountId: "a1", folders: ["b2", "b1"], inbox: "b1" };
    const other = { accountId: "a2", folders: ["b9"], inbox: undefined };
    expect(JSON.stringify(mapsOf([one, other]))).toBe(JSON.stringify(mapsOf([other, { ...one, folders: ["b1", "b2"] }])));
    expect(mapsOf([one]).emailPush).toMatchObject({ a1: { filter: { operator: "OR", conditions: [{ inMailbox: "b1" }, { inMailbox: "b2" }] } } });
  });

  it("of an account without folders is only what is about the account", () => {
    expect(mapsOf([{ accountId: "a1", folders: [], inbox: undefined }])).toEqual({ emailPush: {}, emailCount: {}, muuNotices: { a1: { kinds: null } } });
  });
});

describe("the subscriptions of a session", () => {
  it("are made, proved, changed and ended", async () => {
    const { subscriptions, asked } = answering(
      ["PushSubscription/set", { created: { s: { id: "P1", "muu:state": "pending" } } }],
      ["PushSubscription/set", { updated: { P1: null } }],
      ["PushSubscription/set", { destroyed: ["P1"] }],
    );
    const wishes = [{ accountId: "a1", folders: ["b1"], inbox: "b1" }];
    expect(await subscriptions.create({ deviceClientId: "d", url: "https://relay.example.com/p/v1/x", keys: { p256dh: "p", auth: "a" }, wishes })).toBe("P1");
    await subscriptions.verify("P1", "c0de");
    await subscriptions.destroy(["P1"]);
    expect(asked[0]?.calls[0]?.[1]).toEqual({ create: { s: { deviceClientId: "d", url: "https://relay.example.com/p/v1/x", keys: { p256dh: "p", auth: "a" }, types: [], ...mapsOf(wishes) } } });
    expect(asked[1]?.calls[0]?.[1]).toEqual({ update: { P1: { verificationCode: "c0de" } } });
    expect(asked[0]?.using).toEqual(["urn:ietf:params:jmap:core", CAP_PUSH]);
  });

  it("are listed with a state that may be new", async () => {
    const { subscriptions } = answering(["PushSubscription/get", { list: [{ id: "P1", deviceClientId: "d", "muu:state": "active" }, { id: "P2", "muu:state": "dreaming" }, 7, {}] }]);
    expect(await subscriptions.list()).toEqual({
      sessionState: "s7",
      subscriptions: [{ id: "P1", deviceClientId: "d", state: "active" }, { id: "P2", deviceClientId: "", state: "unknown" }],
    });
  });

  it("say why not, with the code of the server", async () => {
    const { subscriptions } = answering(
      ["PushSubscription/set", { notCreated: { s: { type: "rateLimit" } } }],
      ["PushSubscription/set", { notUpdated: { P1: { type: "invalidProperties" } } }],
      ["error", { type: "forbidden" }],
      ["PushSubscription/set", {}],
    );
    const code = (work: Promise<unknown>): Promise<unknown> => work.then(() => "done", (error: unknown) => (error instanceof PushRefused ? error.code : error));
    expect(await code(subscriptions.create({ deviceClientId: "d", url: "u", keys: { p256dh: "p", auth: "a" }, wishes: [] }))).toBe("rateLimit");
    expect(await code(subscriptions.verify("P1", "no"))).toBe("invalidProperties");
    expect(await code(subscriptions.list())).toBe("forbidden");
    expect(await code(subscriptions.change("P1", []))).toBe("unknown");
  });

  it("that are not there any more are ended", async () => {
    const { subscriptions, asked } = answering(
      ["PushSubscription/set", { notDestroyed: { P1: { type: "notFound" } } }],
      ["PushSubscription/set", { notDestroyed: { P1: { type: "serverFail" } } }],
    );
    await subscriptions.destroy([]);
    expect(asked).toHaveLength(0);
    await subscriptions.destroy(["P1"]);
    await expect(subscriptions.destroy(["P1"])).rejects.toEqual(new PushRefused("serverFail"));
  });
});
