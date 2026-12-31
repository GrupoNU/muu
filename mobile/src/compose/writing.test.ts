import { ANA, EVA, rest, SendingBench, type Moment } from "../test/writing";
import { accountKey } from "../state/accounts";

const MINUTE = 60_000;
const lost = (method: string, moment: Moment, times = 1) => {
  let left = times;
  return (methods: readonly string[], when: Moment): boolean => {
    if (when !== moment || !methods.includes(method) || left === 0) return false;
    left -= 1;
    return true;
  };
};

describe("sending", () => {
  it("makes the message, submits it, and lets go of it only when it was accepted", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    expect(bench.writing.send(id)).toBeUndefined();
    await rest();
    expect(bench.writing.find(id)?.sending?.stage).toBe("submitted");
    expect(bench.writing.getState().undoUntil[id]).toBe(bench.clock.now + 10_000);
    expect(await bench.left(ANA)).toBe(1);
    // The server holds it. Nobody says that it was sent.
    await bench.clock.pass(9000);
    expect(bench.writing.getState().event).toBeUndefined();
    await bench.clock.pass(MINUTE);
    expect(bench.writing.getState().event).toMatchObject({ kind: "sent", id });
    expect(bench.writing.find(id)).toBeUndefined();
    expect([...bench.disk.held.keys()]).toEqual([]);
    expect(await bench.inside(ANA, "sent")).toHaveLength(1);
    expect(await bench.inside(ANA, "drafts")).toHaveLength(0);
  });

  it("takes two presses for one", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    expect(bench.writing.send(id)).toBeUndefined();
    expect(bench.writing.send(id)).toBe("sending");
    await rest();
    expect(bench.writing.send(id)).toBe("sending");
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
  });

  it("says what is missing instead of guessing", async () => {
    const bench = await SendingBench.open();
    expect(bench.writing.send(await bench.write(ANA, { to: [] }))).toBe("noRecipients");
    expect(bench.writing.send(await bench.write(ANA, { cc: [{ name: null, email: "bea@" }] }))).toBe("badAddress");
    // Somebody was being added. The message does not leave without them.
    expect(bench.writing.send(await bench.write(ANA, { typed: { cc: "carla@example" } }))).toBe("badAddress");
    expect(bench.log.some(({ name }) => name === "EmailSubmission/set")).toBe(false);
  });

  it("waits for a connection, and then sends it once", async () => {
    const bench = await SendingBench.open();
    bench.offline = true;
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await bench.clock.pass(10 * MINUTE);
    expect(bench.writing.getState().waiting.has(id)).toBe(true);
    bench.offline = false;
    bench.writing.resume();
    bench.writing.resume();
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
    expect(bench.writing.find(id)).toBeUndefined();
  });

  it.each(["queued", "creating", "submitting"])("does not send late what had an hour to leave by (%s)", async (stage) => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const until = bench.clock.now + 60 * MINUTE;
    if (stage === "queued") bench.disconnect(ANA);
    else {
      const method = stage === "creating" ? "Email/set" : "EmailSubmission/set";
      let seen = false;
      bench.lose = (methods) => (seen ||= methods.includes(method));
    }
    bench.writing.send(id, { seed: "act", until });
    await bench.clock.pass(30 * MINUTE);
    expect(bench.writing.find(id)?.sending?.stage).toBe(stage);
    await bench.kill();
    await bench.clock.pass(31 * MINUTE);
    if (stage === "queued") await bench.connect(ANA);
    bench.lose = () => false;
    bench.writing.resume();
    await bench.clock.pass(5 * MINUTE);
    expect(bench.writing.find(id)).toMatchObject({ cameBack: "late" });
    expect(bench.writing.find(id)?.sending).toBeUndefined();
    expect(await bench.left(ANA)).toBe(0);
    // And it can still be sent, once.
    expect(bench.writing.send(id)).toBeUndefined();
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
  });

  it("does not call back, nor give back, what left in time without this phone knowing", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    let seen = false;
    bench.lose = (methods, moment) => seen || (seen = moment === "after" && methods.includes("EmailSubmission/set"));
    bench.writing.send(id, { seed: "act", until: bench.clock.now + 60 * MINUTE });
    await bench.clock.pass(61 * MINUTE);
    bench.lose = () => false;
    bench.writing.resume();
    await bench.clock.pass(5 * MINUTE);
    expect(await bench.left(ANA)).toBe(1);
    expect(bench.writing.find(id)).toBeUndefined();
    expect(bench.writing.getState().event).toMatchObject({ kind: "sent", id });
  });

  it("asks nothing of an account that cannot be used, and goes on when it can", async () => {
    const bench = await SendingBench.open();
    bench.disconnect(ANA);
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await bench.clock.pass(10 * MINUTE);
    expect(bench.log.filter(({ to, name }) => to === "eva" && name.endsWith("/set"))).toEqual([]);
    await bench.connect(ANA);
    bench.writing.resume();
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
  });

  it("says why it was refused, and lets it be corrected and sent again", async () => {
    const bench = await SendingBench.open();
    await bench.connect(ANA, { readOnly: true });
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    expect(bench.writing.find(id)?.sending).toMatchObject({ stage: "refused", code: "readOnly" });
    expect(await bench.inside(ANA, "drafts")).toHaveLength(0);
    await bench.connect(ANA);
    expect(bench.writing.send(id)).toBeUndefined();
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
  });
});

/**
 * Every request of a message on its way, lost on the way there and on the way
 * back, with the app going on and with the app closed by the system. Always: one
 * message sent, one in Sent, nothing in Drafts, and the person told only then.
 */
describe.each(["goes on", "is killed"])("when a request is lost and the app %s", (fate) => {
  it.each(
    ["Email/set", "EmailSubmission/get", "Email/get", "EmailSubmission/set", "Email/query"].flatMap((method) =>
      (["before", "after"] as const).flatMap((moment) => [1, 2, 3].map((times) => [method, moment, times] as const)),
    ),
  )("%s, %s, %i times", async (method, moment, times) => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    // With a copy in Drafts already, as when somebody took their time.
    await bench.clock.pass(MINUTE);
    bench.writing.edit(id, (draft) => ({ ...draft, subject: "Otra vez" }));
    const lose = lost(method, moment, times);
    bench.lose = lose;
    expect(bench.writing.send(id)).toBeUndefined();
    if (fate === "is killed") {
      for (let turn = 0; turn < 4; turn += 1) {
        await rest();
        await bench.kill();
      }
    }
    await bench.clock.pass(20 * MINUTE);
    bench.writing.resume();
    await bench.clock.pass(20 * MINUTE);
    expect(await bench.submissions(ANA)).toHaveLength(1);
    expect((await bench.inside(ANA, "sent")).map(({ subject }) => subject)).toEqual(["Otra vez"]);
    expect(await bench.inside(ANA, "drafts")).toEqual([]);
    expect(bench.writing.find(id)).toBeUndefined();
  });

  it("at any point at all", async () => {
    // One request after another: each run loses the answer of the next one.
    for (let nth = 0; nth < 14; nth += 1) {
      const bench = await SendingBench.open();
      const id = await bench.write(ANA);
      let seen = 0;
      bench.lose = (_methods, moment) => moment === "after" && seen++ === nth;
      bench.writing.send(id);
      await rest();
      if (fate === "is killed") await bench.kill();
      await bench.clock.pass(20 * MINUTE);
      expect(await bench.submissions(ANA)).toHaveLength(1);
      expect(await bench.inside(ANA, "drafts")).toEqual([]);
      expect(bench.writing.find(id)).toBeUndefined();
    }
  });
});

describe("calling a message back", () => {
  it("cancels it on the server, and it can be written again and sent once more", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    bench.writing.undo(id);
    await rest();
    expect(bench.writing.getState().event).toMatchObject({ kind: "back", id });
    expect(await bench.left(ANA)).toBe(0);
    // It was not sent, so it is not with the sent ones.
    expect(await bench.inside(ANA, "sent")).toEqual([]);
    expect(await bench.inside(ANA, "drafts")).toHaveLength(1);

    bench.writing.reopen(id);
    bench.writing.edit(id, (draft) => ({ ...draft, subject: "Mejor así" }));
    bench.writing.send(id);
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
    expect((await bench.inside(ANA, "sent")).map(({ subject }) => subject)).toEqual(["Mejor así"]);
    expect(await bench.inside(ANA, "drafts")).toEqual([]);
  });

  it("goes on putting it back in Drafts until it is there", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    // Only the request that moves it: the one that cancels got there.
    bench.lose = lost("Email/set", "before");
    bench.writing.undo(id);
    await rest();
    expect(bench.writing.find(id)?.refile).toBeDefined();
    await bench.kill();
    await bench.clock.pass(MINUTE);
    expect(await bench.inside(ANA, "sent")).toEqual([]);
    expect(await bench.inside(ANA, "drafts")).toHaveLength(1);
    expect(bench.writing.find(id)?.refile).toBeUndefined();
  });

  it("says that it is late when it is", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    bench.clock.now += 11_000;
    bench.writing.undo(id);
    await rest();
    expect(bench.writing.getState().event).toMatchObject({ kind: "sent", id });
    expect(await bench.left(ANA)).toBe(1);
  });

  it("does not say it was canceled without the server's word", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    bench.offline = true;
    bench.writing.undo(id);
    await rest();
    expect(bench.writing.find(id)?.sending).toMatchObject({ stage: "submitted", stop: true });
    expect(bench.writing.getState().event?.kind).not.toBe("back");
    bench.offline = false;
    await bench.clock.pass(3000);
    expect(bench.writing.getState().event).toMatchObject({ kind: "back" });
    expect(await bench.left(ANA)).toBe(0);
  });

  it.each(["before", "after"] as const)("before knowing whether it was submitted, lost %s", async (moment) => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.lose = lost("EmailSubmission/set", moment);
    bench.writing.send(id);
    await rest();
    expect(bench.writing.find(id)?.sending?.stage).toBe("submitting");
    bench.writing.undo(id);
    await bench.clock.pass(3000);
    expect(bench.writing.getState().event).toMatchObject({ kind: "back" });
    expect(await bench.left(ANA)).toBe(0);
    await bench.clock.pass(20 * MINUTE);
    expect(await bench.left(ANA)).toBe(0);
    expect(bench.writing.find(id)?.subject).toBe("Hola");
  });

  it("leaves nothing for a request that arrives after it was called back", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.hold = (methods) => methods.includes("EmailSubmission/set");
    bench.writing.send(id);
    await rest();
    bench.hold = () => false;
    bench.writing.undo(id);
    await bench.clock.pass(3000);
    expect(bench.writing.getState().event).toMatchObject({ kind: "back" });
    await bench.arriveLate();
    expect(await bench.left(ANA)).toBe(0);
  });

  it("before it left the phone asks nobody", async () => {
    const bench = await SendingBench.open();
    bench.offline = true;
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    bench.writing.undo(id);
    await rest();
    expect(bench.writing.getState().event).toMatchObject({ kind: "back" });
    expect(bench.writing.find(id)?.sending).toBeUndefined();
  });
});

it("asks whether the message is there before making it again", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  bench.lose = lost("Email/set", "after");
  bench.writing.send(id);
  await bench.clock.pass(MINUTE);
  expect(await bench.left(ANA)).toBe(1);
  expect(bench.log.filter(({ name, args }) => name === "Email/set" && args.create !== undefined)).toHaveLength(1);
});

it("asks the server for nothing that the phone could not write down first", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  // The phone runs out of room just after the message was made.
  bench.lose = (methods, moment) => {
    if (moment === "after" && methods.includes("Email/set")) bench.disk.broken = true;
    return false;
  };
  bench.writing.send(id);
  await bench.clock.pass(5 * MINUTE);
  expect(await bench.submissions(ANA)).toEqual([]);
  // And closed there, it goes on from what it had written.
  bench.disk.broken = false;
  bench.lose = () => false;
  await bench.kill();
  await bench.clock.pass(5 * MINUTE);
  expect(await bench.submissions(ANA)).toHaveLength(1);
  expect(await bench.inside(ANA, "drafts")).toEqual([]);
});

it("finds the message among the sent ones before making another", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  bench.writing.send(id);
  await rest();
  const { sending } = bench.writing.find(id) ?? {};
  if (sending?.stage !== "submitted") throw new Error("not there yet");
  // What the phone would have, had it lost the last two things it wrote.
  const { messageId } = sending;
  const [path = "", text = ""] = [...bench.disk.held].find(([name]) => name.endsWith(".draft")) ?? [];
  bench.disk.held.set(path, JSON.stringify({ ...(JSON.parse(text) as object), sending: { stage: "creating", messageId } }));
  await bench.kill();
  await bench.clock.pass(5 * MINUTE);
  expect(await bench.submissions(ANA)).toHaveLength(1);
});

it("does not say that it is back when nobody knows whether it left", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  bench.lose = lost("EmailSubmission/set", "after");
  bench.writing.send(id);
  await rest();
  // Somebody took the record away, and the message is with the sent ones.
  bench.servers.get("ana")?.server.forgetSubmissions();
  bench.writing.undo(id);
  await bench.clock.pass(3000);
  expect(bench.writing.find(id)?.sending).toMatchObject({ stage: "refused", code: "unknownFate" });
});

it("sends once although the first request arrives after the second", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  let once = true;
  bench.hold = (methods) => methods.includes("EmailSubmission/set") && once && !(once = false);
  bench.writing.send(id);
  await bench.clock.pass(3000);
  await bench.arriveLate();
  await bench.clock.pass(MINUTE);
  expect(await bench.submissions(ANA)).toHaveLength(1);
  expect(bench.writing.find(id)).toBeUndefined();
});

describe("a message with a date", () => {
  it("is the server's from then on", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const sendAt = new Date(bench.clock.now + 24 * 60 * MINUTE).toISOString();
    bench.writing.send(id, { sendAt });
    await bench.clock.pass(MINUTE);
    expect(bench.writing.getState().event).toMatchObject({ kind: "scheduled", sendAt });
    expect(bench.writing.find(id)).toBeUndefined();
    expect(await bench.left(ANA)).toBe(1);
    // Still a draft, until then: only one.
    expect(await bench.inside(ANA, "drafts")).toHaveLength(1);
  });
});

describe("a message with a date, on a phone with the wrong time", () => {
  const HOUR = 60 * MINUTE;

  it.each([3 * HOUR, 5 * MINUTE, -5 * MINUTE, -3 * HOUR])("does not leave: the server is %i ms ahead", async (ahead) => {
    const bench = await SendingBench.open();
    const { server } = bench.servers.get("ana") ?? {};
    if (server === undefined) throw new Error("no server");
    server.ahead = ahead;
    const id = await bench.write(ANA);
    // "In an hour", by this phone: for the server it may have gone by.
    const sendAt = new Date(bench.clock.now + HOUR).toISOString();
    bench.writing.send(id, { sendAt });
    await bench.clock.pass(MINUTE);
    expect(await bench.submissions(ANA)).toEqual([]);
    expect(bench.writing.find(id)?.sending).toEqual({ stage: "refused", code: "clock" });
    expect(await bench.inside(ANA, "drafts")).toHaveLength(1);
    expect((await bench.writing.clockGap(ANA))?.there.getTime()).toBe(bench.clock.now + ahead);
    // With the time put right, it is the hour that was meant.
    server.ahead = 0;
    expect(await bench.writing.clockGap(ANA)).toBeUndefined();
    expect(bench.writing.send(id, { sendAt })).toBeUndefined();
    await bench.clock.pass(MINUTE);
    expect(bench.writing.getState().event).toMatchObject({ kind: "scheduled", sendAt });
    expect(await bench.inside(ANA, "drafts")).toHaveLength(1);
  });

  it("without a date it is sent all the same", async () => {
    const bench = await SendingBench.open();
    const { server } = bench.servers.get("ana") ?? {};
    if (server !== undefined) server.ahead = 3 * HOUR;
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await bench.clock.pass(MINUTE);
    expect(bench.writing.getState().event).toMatchObject({ kind: "sent", id });
  });

  it("is never said to be scheduled when the server took it as one to send now", async () => {
    const bench = await SendingBench.open();
    const { server } = bench.servers.get("ana") ?? {};
    if (server === undefined) throw new Error("no server");
    // The one case that the comparison cannot see: a server that does not say what time it is.
    server.ahead = 3 * HOUR;
    const undated = server.fetch;
    Object.assign(server, {
      fetch: async (...args: Parameters<typeof fetch>) => {
        const answer = await undated(...args);
        answer.headers.delete("Date");
        return answer;
      },
    });
    const id = await bench.write(ANA);
    bench.writing.send(id, { sendAt: new Date(bench.clock.now + HOUR).toISOString() });
    await rest();
    // It is on its way, and can be called back.
    expect(bench.writing.find(id)?.sending).toMatchObject({ stage: "submitted" });
    expect(bench.writing.find(id)?.sending?.sendAt).toBeUndefined();
    expect(bench.writing.getState().undoUntil[id]).toBe(bench.clock.now + 10_000);
    expect(bench.writing.getState().event).toBeUndefined();
    bench.writing.undo(id);
    await bench.clock.pass(3000);
    expect(bench.writing.getState().event).toMatchObject({ kind: "back", id });
    expect(await bench.left(ANA)).toBe(0);
    expect(await bench.inside(ANA, "sent")).toEqual([]);
    // And left alone it is sent, and not a draft any more.
    bench.writing.send(id, { sendAt: new Date(bench.clock.now + HOUR).toISOString() });
    await bench.clock.pass(MINUTE);
    expect(bench.writing.getState().event).toMatchObject({ kind: "sent", id });
    expect(await bench.inside(ANA, "sent")).toHaveLength(1);
    expect(await bench.inside(ANA, "drafts")).toEqual([]);
  });
});

/**
 * A server restored from a backup gives its numbers out again. What a phone wrote
 * down before that names other mail now, and none of it may be touched.
 */
describe("after the server was restored from a backup", () => {
  interface Held {
    readonly emails: Map<string, Record<string, unknown>>;
    submissions: readonly { readonly id: string; readonly emailId: string; readonly sendAt: string; readonly canceled?: boolean }[];
  }
  const heldBy = (bench: SendingBench): Held => {
    const { accounts } = bench.servers.get("ana")?.server as unknown as { readonly accounts: ReadonlyMap<string, Held> };
    const held = accounts.get("a1");
    if (held === undefined) throw new Error("no such account");
    return held;
  };
  /** The message with this id is another one from now on: a draft of the same person. */
  const replace = (bench: SendingBench, emailId: string): void => {
    heldBy(bench).emails.set(emailId, {
      id: emailId,
      threadId: "other",
      messageId: ["other@example.com"],
      receivedAt: new Date(bench.clock.now).toISOString(),
      subject: "Otro",
      keywords: { $draft: true },
      mailboxIds: { drafts: true },
      to: [{ name: null, email: "carla@example.org" }],
    });
  };
  const others = async (bench: SendingBench): Promise<number> => (await bench.inside(ANA, "drafts")).filter(({ subject }) => subject === "Otro").length;

  it.each([
    ["the submission is of another message", false],
    ["both numbers were given out again", true],
  ])("Undo calls nothing else back: %s", async (_case, both) => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    const { sending } = bench.writing.find(id) ?? {};
    if (sending?.stage !== "submitted") throw new Error("not there yet");
    const held = heldBy(bench);
    replace(bench, both ? sending.emailId : "another");
    held.submissions = [{ id: sending.submissionId, emailId: both ? sending.emailId : "another", sendAt: new Date(bench.clock.now + 24 * 60 * MINUTE).toISOString() }];
    bench.writing.undo(id);
    await bench.clock.pass(3000);
    expect(held.submissions[0]?.canceled).toBeUndefined();
    expect(bench.writing.find(id)?.sending).toMatchObject({ stage: "refused", code: "unknownFate" });
    expect(await others(bench)).toBe(1);
  });

  it("does not say that it was sent because another one was", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    const { sending } = bench.writing.find(id) ?? {};
    if (sending?.stage !== "submitted") throw new Error("not there yet");
    replace(bench, sending.emailId);
    await bench.clock.pass(MINUTE);
    expect(bench.writing.getState().event).toMatchObject({ kind: "refused", id });
    expect(bench.writing.find(id)?.sending).toMatchObject({ code: "unknownFate" });
  });

  it.each([false, true])("does not send another draft in its place (called back: %s)", async (undone) => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.lose = lost("EmailSubmission/set", "before");
    bench.writing.send(id);
    await rest();
    const { sending } = bench.writing.find(id) ?? {};
    if (sending?.stage !== "submitting") throw new Error("not there yet");
    replace(bench, sending.emailId);
    if (undone) bench.writing.undo(id);
    await bench.clock.pass(5 * MINUTE);
    expect(await bench.submissions(ANA)).toEqual([]);
    expect(await others(bench)).toBe(1);
    expect(bench.writing.find(id)?.sending).toMatchObject({ stage: "refused", code: "unknownFate" });
  });

  it("throws no other draft away: neither for a newer copy, nor with this one", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.clock.pass(MINUTE);
    const first = bench.writing.find(id)?.saved?.emailId ?? "";
    replace(bench, first);
    bench.writing.edit(id, (draft) => ({ ...draft, subject: "Hola otra vez" }));
    await bench.clock.pass(MINUTE);
    expect(await others(bench)).toBe(1);
    const second = bench.writing.find(id)?.saved?.emailId ?? "";
    expect(second).not.toBe(first);
    replace(bench, second);
    bench.writing.discard(id);
    await bench.clock.pass(MINUTE);
    expect(await others(bench)).toBe(2);
    expect(await bench.inside(ANA, "trash")).toEqual([]);
    expect(bench.writing.find(id)).toBeUndefined();
  });

  it("puts back in Drafts the message, wherever it is now, and not another one", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.writing.send(id);
    await rest();
    const { sending } = bench.writing.find(id) ?? {};
    if (sending?.stage !== "submitted") throw new Error("not there yet");
    bench.lose = lost("Email/set", "before");
    bench.writing.undo(id);
    await rest();
    // Moved, the message has another id; and its old one is in use.
    const { emails } = heldBy(bench);
    emails.set("moved", { ...emails.get(sending.emailId), id: "moved" });
    replace(bench, sending.emailId);
    await bench.clock.pass(MINUTE);
    expect(await bench.inside(ANA, "sent")).toEqual([]);
    expect(bench.writing.find(id)?.saved?.emailId).toBe("moved");
    expect(await others(bench)).toBe(1);
  });
});

/**
 * The phone's own memory goes back: a damaged journal, or a disk that said it had
 * written what it had not. What was sent is there as if it were not.
 */
describe("a phone whose storage goes back in time", () => {
  /** Sends a message with everything working, and hands over what the phone had written at each stage. */
  const stages = async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const kept = new Map<string, string>();
    const seal = bench.disk.seal.bind(bench.disk);
    bench.disk.seal = (path, text) => {
      const { sending } = JSON.parse(text) as { readonly sending?: { readonly stage: string } };
      if (sending !== undefined) kept.set(sending.stage, text);
      return seal(path, text);
    };
    bench.writing.send(id);
    await bench.clock.pass(MINUTE);
    expect(await bench.inside(ANA, "sent")).toHaveLength(1);
    expect(bench.disk.held.size).toBe(0);
    return { bench, id, kept, back: async (stage: string) => {
      bench.disk.held.set(`ana/${id}.draft`, kept.get(stage) ?? "");
      await bench.kill();
      await bench.clock.pass(20 * MINUTE);
    } };
  };
  const outcome = async (bench: SendingBench, id: string) => ({
    sent: await bench.left(ANA),
    drafts: (await bench.inside(ANA, "drafts")).length,
    here: bench.writing.find(id)?.sending,
  });

  it.each(["queued", "creating", "submitting", "submitted", "gone"])("to when it was %s does not send it again", async (stage) => {
    const { bench, id, back } = await stages();
    await back(stage);
    expect(await outcome(bench, id)).toEqual({ sent: 1, drafts: 0, here: undefined });
  });

  it("does not send it again although the copy in Sent is somewhere else by now: the server knows", async () => {
    const { bench, id, back } = await stages();
    const { accounts } = bench.servers.get("ana")?.server as unknown as { readonly accounts: ReadonlyMap<string, { readonly emails: Map<string, Record<string, unknown>> }> };
    const emails = accounts.get("a1")?.emails;
    for (const [one, email] of emails ?? []) emails?.set(one, { ...email, mailboxIds: { archive: true } });
    await back("queued");
    expect(await outcome(bench, id)).toEqual({ sent: 1, drafts: 0, here: undefined });
  });

  it("says that it does not know when nothing is left to tell that it was this one", async () => {
    const { bench, id, back } = await stages();
    const { accounts } = bench.servers.get("ana")?.server as unknown as { readonly accounts: ReadonlyMap<string, { readonly emails: Map<string, unknown> }> };
    accounts.get("a1")?.emails.clear();
    await back("queued");
    expect(await outcome(bench, id)).toMatchObject({ sent: 1, here: { stage: "refused", code: "unknownFate" } });
  });
});

it("goes under one Message-ID in every try, and under a new one after it was called back", async () => {
  const bench = await SendingBench.open();
  bench.offline = true;
  const id = await bench.write(ANA);
  const messageId = (): string | undefined => {
    const { sending } = bench.writing.find(id) ?? {};
    return sending !== undefined && "messageId" in sending ? sending.messageId : undefined;
  };
  bench.writing.send(id);
  const first = messageId();
  expect(first).toMatch(/@example\.com$/);
  await bench.clock.pass(5 * MINUTE);
  await bench.kill();
  expect(messageId()).toBe(first);
  bench.offline = false;
  bench.lose = lost("Email/set", "before", 3);
  bench.writing.resume();
  await rest();
  bench.lose = () => false;
  await bench.clock.pass(3000);
  expect(messageId()).toBe(first);
  bench.writing.undo(id);
  await rest();
  bench.writing.send(id);
  expect(messageId()).not.toBe(first);
  await bench.clock.pass(MINUTE);
  expect(await bench.left(ANA)).toBe(1);
});

it("makes the draft again when the message that was called back is nowhere", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  bench.writing.send(id);
  await rest();
  bench.lose = lost("Email/set", "before");
  bench.writing.undo(id);
  await rest();
  const [sent] = await bench.inside(ANA, "sent");
  const { accounts } = bench.servers.get("ana")?.server as unknown as { readonly accounts: ReadonlyMap<string, { readonly emails: Map<string, unknown> }> };
  accounts.get("a1")?.emails.delete(sent?.id as string);
  await bench.clock.pass(5 * MINUTE);
  expect((await bench.inside(ANA, "drafts")).map(({ subject }) => subject)).toEqual(["Hola"]);
  expect(await bench.left(ANA)).toBe(0);
});

it("keeps on the list an earlier copy that the server would not take away", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  await bench.clock.pass(MINUTE);
  const { server } = bench.servers.get("ana") ?? {};
  if (server === undefined) throw new Error("no server");
  const real = server.fetch;
  let refusing = true;
  Object.assign(server, {
    fetch: (input: string, init?: RequestInit) => {
      const { methodCalls = [] } = typeof init?.body === "string" ? (JSON.parse(init.body) as { methodCalls?: [string, { update?: Record<string, unknown> }, string][] }) : {};
      const [name, args, call] = methodCalls[0] ?? [];
      if (!refusing || name !== "Email/set" || args?.update === undefined) return real(input, init);
      const notUpdated = Object.fromEntries(Object.keys(args.update).map((one) => [one, { type: "serverFail" }]));
      return Promise.resolve(new Response(JSON.stringify({ methodResponses: [[name, { notUpdated }, call]] })));
    },
  });
  bench.writing.edit(id, (draft) => ({ ...draft, subject: "Otra vez" }));
  await bench.clock.pass(MINUTE);
  expect(bench.writing.find(id)?.old).toHaveLength(1);
  expect(await bench.inside(ANA, "drafts")).toHaveLength(2);
  refusing = false;
  bench.writing.send(id);
  await bench.clock.pass(5 * MINUTE);
  expect(await bench.inside(ANA, "drafts")).toEqual([]);
  expect(await bench.left(ANA)).toBe(1);
});

describe("what was written", () => {
  it("is on the phone in half a second, whatever happens next", async () => {
    const bench = await SendingBench.open();
    bench.offline = true;
    const id = await bench.write(ANA, { body: { text: "No te pierdas", spans: [] } });
    await bench.clock.pass(500);
    await bench.kill();
    expect(bench.writing.find(id)?.body.text).toBe("No te pierdas");
  });

  it("is on the phone at once when the app leaves the screen", async () => {
    const bench = await SendingBench.open();
    // Nor does it need a server for it.
    bench.disconnect(ANA);
    const id = await bench.write(ANA);
    await bench.writing.leaveScreen();
    await bench.kill();
    expect(bench.writing.find(id)?.subject).toBe("Hola");
  });

  it("goes to Drafts, one copy however many times it changes", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    for (let turn = 0; turn < 5; turn += 1) {
      bench.writing.edit(id, (draft) => ({ ...draft, subject: `Hola ${turn}` }));
      await bench.clock.pass(MINUTE);
    }
    expect((await bench.inside(ANA, "drafts")).map(({ subject }) => subject)).toEqual(["Hola 4"]);
    expect(await bench.inside(ANA, "trash")).toEqual([]);
  });

  it("survives a copy whose answer was lost, without leaving two", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.lose = lost("Email/set", "after", 2);
    await bench.clock.pass(5 * MINUTE);
    await bench.kill();
    await bench.clock.pass(5 * MINUTE);
    expect(await bench.inside(ANA, "drafts")).toHaveLength(1);
    expect(bench.writing.find(id)?.saved).toBeDefined();
  });

  it("says when the phone cannot keep it", async () => {
    const bench = await SendingBench.open();
    bench.disk.broken = true;
    const id = await bench.write(ANA);
    await bench.clock.pass(500);
    expect(bench.writing.getState().unstored.has(id)).toBe(true);
    // Not on the phone first, so not to the server either.
    bench.writing.send(id);
    await rest();
    expect(await bench.left(ANA)).toBe(0);
    bench.disk.broken = false;
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
  });

  it("is not kept when it is nothing, and is thrown away when asked", async () => {
    const bench = await SendingBench.open();
    const empty = await bench.write(ANA, { to: [], subject: "", body: { text: "", spans: [] } });
    bench.writing.leave(empty);
    await rest();
    expect(bench.writing.find(empty)).toBeUndefined();
    const id = await bench.write(ANA);
    await bench.clock.pass(MINUTE);
    bench.writing.discard(id);
    await rest();
    expect(await bench.inside(ANA, "drafts")).toEqual([]);
    expect(await bench.inside(ANA, "trash")).toHaveLength(1);
    expect([...bench.disk.held.keys()]).toEqual([]);
  });

  it("never takes away an earlier copy that became a sent message", async () => {
    const bench = await SendingBench.open();
    const sent = await bench.write(ANA);
    bench.writing.send(sent);
    await bench.clock.pass(MINUTE);
    const [message] = await bench.inside(ANA, "sent");
    const id = await bench.write(ANA, { old: [{ emailId: message?.id as string, messageId: (message?.messageId as string[])[0] ?? "", ours: true }] });
    await bench.clock.pass(MINUTE);
    expect(bench.writing.find(id)?.old).toBeUndefined();
    expect(await bench.inside(ANA, "sent")).toHaveLength(1);
  });

  it("does not take a sent message for an old copy of itself", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.clock.pass(MINUTE);
    const [copy] = await bench.inside(ANA, "drafts");
    // Sent from the computer meanwhile.
    await bench.servers.get("ana")?.server.fetch(`${ANA.server}/jmap/api`, {
      method: "POST",
      body: JSON.stringify({
        methodCalls: [
          ["Email/set", { accountId: "a1", update: { [copy?.id as string]: { mailboxIds: { sent: true }, "keywords/$draft": null } } }, "u"],
        ],
      }),
    });
    bench.writing.edit(id, (draft) => ({ ...draft, subject: "Hola de nuevo" }));
    await bench.clock.pass(MINUTE);
    expect(await bench.inside(ANA, "sent")).toHaveLength(1);
    // And it is not sent again without asking.
    expect(bench.writing.send(id)).toBe("changedElsewhere");
    expect(bench.writing.send(id, { anyway: true })).toBeUndefined();
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
  });
});

describe("files", () => {
  const PLAN = { name: "plano.pdf", type: "application/pdf", size: 4 };
  const copyIn = (bench: SendingBench) => (path: string) => {
    bench.disk.held.set(path, "%PDF");
    return Promise.resolve(4);
  };

  it("go up while the person writes, and the message waits for them", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.lose = lost("upload", "before");
    await bench.writing.attach(id, PLAN, copyIn(bench));
    bench.writing.send(id);
    await rest();
    expect(await bench.left(ANA)).toBe(0);
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
    const [sent] = await bench.inside(ANA, "sent");
    expect(sent?.attachments).toMatchObject([{ name: "plano.pdf", type: "application/pdf" }]);
    expect([...bench.disk.held.keys()]).toEqual([]);
  });

  it("are in the draft of the server too, although they went up after it was saved", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.lose = (methods, moment) => moment === "before" && methods.includes("upload");
    await bench.writing.attach(id, PLAN, copyIn(bench));
    await bench.clock.pass(MINUTE);
    expect(await bench.inside(ANA, "drafts")).toMatchObject([{ attachments: [] }]);
    bench.writing.leave(id);
    bench.lose = () => false;
    await bench.clock.pass(2 * MINUTE);
    expect(await bench.inside(ANA, "drafts")).toMatchObject([{ attachments: [{ name: "plano.pdf" }] }]);
    // Safe there, its copy is no longer needed here.
    expect([...bench.disk.held.keys()].filter((path) => path.includes("files"))).toEqual([]);
    expect(bench.writing.find(id)?.onScreen).toBeUndefined();
    // A week later, from the same phone: the file comes from the draft.
    bench.servers.get("ana")?.server.forgetUploads();
    bench.writing.reopen(id);
    bench.writing.edit(id, (draft) => ({ ...draft, subject: "Ahora sí" }));
    await bench.clock.pass(MINUTE);
    expect(await bench.inside(ANA, "drafts")).toMatchObject([{ subject: "Ahora sí", attachments: [{ name: "plano.pdf" }] }]);
    bench.writing.send(id);
    await bench.clock.pass(MINUTE);
    expect((await bench.inside(ANA, "sent"))[0]?.attachments).toHaveLength(1);
  });

  it("go up again after the app was closed in the middle", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.offline = true;
    await bench.writing.attach(id, PLAN, copyIn(bench));
    bench.writing.send(id);
    await rest();
    await bench.kill();
    bench.offline = false;
    bench.writing.resume();
    await bench.clock.pass(MINUTE);
    expect((await bench.inside(ANA, "sent"))[0]?.attachments).toHaveLength(1);
  });

  it.each([
    [{ ...PLAN, size: 60_000_000 }, "tooLarge"],
    [{ ...PLAN, size: 30_000_000 }, "tooLarge"],
    [{ ...PLAN, name: "factura.pdf.exe" }, "blocked"],
  ])("that cannot go are named before they are copied: %o", async (file, problem) => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const copy = jest.fn(() => Promise.resolve(1));
    await bench.writing.attach(id, file, copy);
    expect(copy).not.toHaveBeenCalled();
    expect(bench.writing.find(id)?.files).toMatchObject([{ problem }]);
    expect(bench.writing.send(id)).toBe("files");
  });

  it("that turn out to be unreadable after Send stop the message, and say so", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    // Whoever offers it is slow, and then has nothing.
    let give = (_error: Error): void => undefined;
    const attached = bench.writing.attach(id, PLAN, () => new Promise((_resolve, reject) => { give = reject; }));
    expect(bench.writing.send(id)).toBeUndefined();
    await rest();
    expect(await bench.left(ANA)).toBe(0);
    give(new Error("gone"));
    await attached;
    await rest();
    expect(bench.writing.find(id)?.sending).toMatchObject({ stage: "refused", code: "files" });
    expect(bench.writing.find(id)?.files).toMatchObject([{ problem: "unreadable" }]);
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(0);
  });

  it("have a limit although the server's is not known", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    bench.disconnect(ANA);
    const copy = jest.fn((_path: string, _most: number) => Promise.reject(Object.assign(new Error("full"), { code: "ERR_NO_ROOM" })));
    await bench.writing.attach(id, { ...PLAN, size: -1 }, copy);
    expect(copy.mock.calls[0]?.[1]).toBe(50_000_000);
    expect(bench.writing.find(id)?.files).toMatchObject([{ problem: "noRoom" }]);
  });

  it.each([
    ["image/png", "image/png"],
    ["image/png\r\nX-Evil: 1", "application/octet-stream"],
    ["", "application/octet-stream"],
    ["un tipo", "application/octet-stream"],
  ])("go up under a type that a header can carry: %j", async (said, type) => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.writing.attach(id, { ...PLAN, type: said }, copyIn(bench));
    expect(bench.writing.find(id)?.files).toMatchObject([{ type }]);
  });

  it("are looked at for the place they were made in before they go up, and say when it may still be there", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.writing.attach(id, PLAN, copyIn(bench));
    expect(bench.cleaned).toEqual([bench.files.copyPath({ account: ANA, id }, bench.writing.find(id)?.files[0]?.id ?? "")]);
    expect(bench.writing.find(id)?.files[0]?.located).toBeUndefined();
    bench.canForget = false;
    await bench.writing.attach(id, PLAN, copyIn(bench));
    expect(bench.writing.find(id)?.files[1]?.located).toBe(true);
    // It is said, and it goes all the same.
    bench.writing.send(id);
    await bench.clock.pass(MINUTE);
    expect((await bench.inside(ANA, "sent"))[0]?.attachments).toHaveLength(2);
  });

  it("that do not fit together are named too", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const copy = (path: string) => {
      bench.disk.held.set(path, "x");
      return Promise.resolve(20_000_000);
    };
    await bench.writing.attach(id, { ...PLAN, size: 20_000_000 }, copy);
    await bench.writing.attach(id, { ...PLAN, size: 20_000_000 }, copy);
    expect(bench.writing.find(id)?.files.map(({ problem }) => problem)).toEqual([undefined, "tooMuch"]);
  });

  it("taken off leave nothing on the phone", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.writing.attach(id, PLAN, copyIn(bench));
    bench.writing.detach(id, bench.writing.find(id)?.files[0]?.id ?? "");
    await rest();
    expect([...bench.disk.held.keys()].filter((path) => path.includes("files"))).toEqual([]);
  });

  it("the server let go of go up again", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.writing.attach(id, PLAN, copyIn(bench));
    await rest();
    // A day went by.
    bench.servers.get("ana")?.server.forgetUploads();
    bench.writing.send(id);
    await bench.clock.pass(MINUTE);
    expect((await bench.inside(ANA, "sent"))[0]?.attachments).toHaveLength(1);
    expect(await bench.left(ANA)).toBe(1);
  });
});

describe("a picture from the camera", () => {
  const PHOTO = { id: "p1", name: "foto.jpg" };

  it("is there although the system closed the app behind the camera", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const path = bench.files.cameraPath("p1");
    await bench.writing.expectPhoto(id, { ...PHOTO, path });
    bench.disk.held.set(path, "JPEG");
    await bench.kill();
    // Out of where the camera could write, and without the place.
    expect(bench.disk.held.has(path)).toBe(false);
    expect(bench.cleaned).toEqual([bench.files.copyPath({ account: ANA, id }, "p1")]);
    expect(bench.writing.getState().event).toMatchObject({ kind: "resumed", id });
    await rest();
    expect(bench.writing.find(id)?.files).toMatchObject([{ name: "foto.jpg", size: 4, blobId: expect.any(String) }]);
  });

  it("leaves nothing when nobody took it", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const path = bench.files.cameraPath("p1");
    await bench.writing.expectPhoto(id, { ...PHOTO, path });
    bench.disk.held.set(path, "");
    await bench.kill();
    expect(bench.writing.find(id)?.files).toEqual([]);
    expect(bench.disk.held.has(path)).toBe(false);
  });

  it("is in the folder of its message while it waits to go up", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const path = bench.files.cameraPath("p1");
    await bench.writing.expectPhoto(id, { ...PHOTO, path });
    bench.disk.held.set(path, "JPEG");
    bench.lose = (methods, moment) => moment === "before" && methods.includes("upload");
    await bench.writing.photoTaken(id, 4);
    const copy = bench.files.copyPath({ account: ANA, id }, "p1");
    expect(bench.disk.held.get(copy)).toBe("JPEG");
    expect(bench.writing.find(id)?.files).toMatchObject([{ copy, size: 4 }]);
  });

  it("is found where it was moved to, when the app was closed right after", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.writing.expectPhoto(id, { ...PHOTO, path: bench.files.cameraPath("p1") });
    bench.disk.held.set(bench.files.copyPath({ account: ANA, id }, "p1"), "JPEG");
    await bench.kill();
    await rest();
    expect(bench.writing.find(id)?.files).toMatchObject([{ size: 4, blobId: expect.any(String) }]);
  });

  it("does not stay when its account goes, nor when no message waits for it", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    const path = bench.files.cameraPath("p1");
    await bench.writing.expectPhoto(id, { ...PHOTO, path });
    bench.disk.held.set(path, "JPEG");
    await bench.files.erase("ana");
    await rest();
    expect([...bench.disk.held.keys()]).toEqual([]);
    bench.disk.held.set(bench.files.cameraPath("p2"), "JPEG");
    await bench.kill();
    expect([...bench.disk.held.keys()]).toEqual([]);
  });
});

it("moves a new message to another account, and leaves nothing of it in the first", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA, { subject: "Cambio de casilla" });
  await bench.clock.pass(MINUTE);
  expect(await bench.inside(ANA, "drafts")).toHaveLength(1);
  await bench.writing.moveTo(id, EVA, "primary", undefined);
  bench.writing.send(id);
  await bench.clock.pass(MINUTE);
  expect(await bench.left(ANA)).toBe(0);
  expect(await bench.inside(ANA, "drafts")).toEqual([]);
  expect((await bench.inside(EVA, "sent")).map(({ subject, from }) => [subject, from])).toEqual([
    ["Cambio de casilla", [{ name: "eva", email: "eva@example.net" }]],
  ]);
  expect([...bench.disk.held.keys()]).toEqual([]);
});

describe("several accounts", () => {
  it("never mix: each message goes out through its own", async () => {
    const bench = await SendingBench.open();
    const ana = await bench.write(ANA, { subject: "De Ana" });
    const eva = await bench.write(EVA, { subject: "De Eva" });
    bench.writing.send(eva);
    bench.writing.send(ana);
    await bench.clock.pass(MINUTE);
    expect((await bench.inside(ANA, "sent")).map(({ subject, from }) => [subject, from])).toEqual([
      ["De Ana", [{ name: "ana", email: "ana@example.com" }]],
    ]);
    expect((await bench.inside(EVA, "sent")).map(({ subject, from }) => [subject, from])).toEqual([
      ["De Eva", [{ name: "eva", email: "eva@example.net" }]],
    ]);
  });

  it("leave nothing behind when one is erased, even with a save on its way", async () => {
    const bench = await SendingBench.open();
    const ana = await bench.write(ANA);
    const eva = await bench.write(EVA);
    await bench.clock.pass(500);
    bench.writing.edit(ana, (draft) => ({ ...draft, subject: "Un secreto" }));
    expect(await bench.files.erase("ana")).toBe(true);
    await bench.clock.pass(MINUTE);
    expect(bench.writing.find(ana)).toBeUndefined();
    expect([...bench.disk.held].filter(([path, text]) => path.startsWith("ana") || text.includes("Un secreto"))).toEqual([]);
    expect(bench.writing.find(eva)).toBeDefined();
  });

  it("does not read what an account that is not here left", async () => {
    const bench = await SendingBench.open();
    await bench.write(ANA);
    await bench.clock.pass(500);
    await bench.start(["eva"]);
    expect(bench.writing.getState().drafts.size).toBe(0);
    expect([...bench.disk.held.keys()]).toEqual([]);
  });

  it("goes on with it when the same person enters again", async () => {
    const bench = await SendingBench.open();
    bench.disconnect(ANA);
    const id = await bench.write(ANA);
    await bench.clock.pass(500);
    const { server } = bench.servers.get("ana") ?? {};
    if (server === undefined) throw new Error("no server");
    const again = { ...ANA, signInId: "ana2" };
    bench.servers.set("ana2", { ref: again, server });
    await bench.files.adopt("ana", "ana2");
    await bench.files.erase("ana");
    await rest();
    expect(bench.writing.find(id)?.account).toEqual(again);
    expect(bench.writing.find(id)?.subject).toBe("Hola");
    await bench.connect(again);
    bench.writing.send(id);
    await bench.clock.pass(MINUTE);
    expect(await bench.left(ANA)).toBe(1);
  });

  it("finds the draft of a message only in its account", async () => {
    const bench = await SendingBench.open();
    const id = await bench.write(ANA);
    await bench.clock.pass(MINUTE);
    const emailId = bench.writing.find(id)?.saved?.emailId ?? "";
    expect(bench.writing.ofEmail(accountKey(ANA), emailId)?.id).toBe(id);
    expect(bench.writing.ofEmail(accountKey(EVA), emailId)).toBeUndefined();
  });
});
