import { mobileLocales } from "@muu/core/i18n/mobileStrings";

import { ANA, rest, SendingBench } from "../test/writing";
import type { LocalDraft, Sending } from "./draft";
import { namesOf, onlyHere, outgoingOf, reasonKey, takeBack } from "./outgoing";
import { newMessage } from "./quote";
import type { WritingState } from "./writing";

const NOW = 1_000_000;
const draft = (change: Partial<LocalDraft>): LocalDraft => ({
  ...newMessage({ account: ANA, id: "d1", now: NOW, newId: () => "f", identities: [], ownAddresses: [], signature: undefined }).draft,
  subject: "Hola",
  edits: 1,
  ...change,
});
const state = (one: LocalDraft, change: Partial<WritingState> = {}): WritingState => ({
  loaded: true, drafts: new Map([[one.id, one]]), open: new Set(), progress: {}, undoUntil: {}, waiting: new Set(), unstored: new Set(), event: undefined, ...change,
});
const kinds = (one: LocalDraft, change?: Partial<WritingState>, now = NOW) => outgoingOf(state(one, change), now).map(({ kind }) => kind);
const waiting = { waiting: new Set(["d1"]) };
const MADE = { messageId: "m", emailId: "e" };
const file = { id: "f1", name: "a.pdf", type: "application/pdf", size: 3 };

describe("what is said of a message on its way", () => {
  it.each<[string, Sending | undefined, readonly string[]]>([
    ["nothing left the phone", { stage: "queued", messageId: "m@example.com" }, ["waiting"]],
    ["at most it is a draft", { stage: "creating", messageId: "m" }, ["waiting"]],
    ["it may have left", { stage: "submitting", ...MADE }, ["checking"]],
    ["it was refused", { stage: "refused", code: "tooLarge" }, ["refused"]],
    ["it left, and only its copies stay", { stage: "gone", ...MADE }, []],
  ])("without a connection, when %s", (_what, sending, expected) => {
    expect(kinds(draft(sending === undefined ? {} : { sending }), waiting)).toEqual(expected);
  });

  it("is nothing while it goes as it should: that is the bar's", () => {
    expect(kinds(draft({ sending: { stage: "submitted", ...MADE, submissionId: "s" } }))).toEqual([]);
    expect(kinds(draft({ sending: { stage: "submitted", ...MADE, submissionId: "s" } }), {}, NOW + 61_000)).toEqual(["slow"]);
  });

  it("names its files while they go up", () => {
    expect(kinds(draft({ sending: { stage: "queued", messageId: "m@example.com" }, files: [file] }))).toEqual(["uploading"]);
  });

  it("offers what was being written when the app was closed, and not what is on the screen or in Drafts", () => {
    expect(kinds(draft({}))).toEqual(["unfinished"]);
    expect(kinds(draft({}), { open: new Set(["d1"]) })).toEqual([]);
    expect(kinds(draft({ saved: { emailId: "e", ours: true, edits: 1 } }))).toEqual([]);
    // Closed in the middle: safe in Drafts, and still what the person was doing.
    expect(kinds(draft({ saved: { emailId: "e", ours: true, edits: 1 }, onScreen: true }))).toEqual(["unfinished"]);
    expect(kinds(draft({ discarded: true }))).toEqual([]);
  });
});

it("counts what goes with an account taken off the phone", () => {
  const count = (change: Partial<LocalDraft>, who = "ana") => onlyHere(state(draft(change)), who);
  expect(count({})).toBe(1);
  expect(count({}, "eva")).toBe(0);
  expect(count({ sending: { stage: "queued", messageId: "m@example.com" } })).toBe(1);
  expect(count({ sending: { stage: "submitted", ...MADE, submissionId: "s" } })).toBe(0);
  expect(count({ saved: { emailId: "e", ours: true, edits: 1 } })).toBe(0);
  expect(count({ edits: 0 })).toBe(0);
});

it("waits for the answer to this call, and not to an earlier one", async () => {
  const bench = await SendingBench.open();
  const id = await bench.write(ANA);
  const back = jest.fn();
  bench.writing.send(id);
  await rest();
  takeBack(bench.writing, id, back);
  await rest();
  expect(back).toHaveBeenCalledTimes(1);
  bench.writing.send(id);
  await rest();
  // Nobody knows whether this one is in time.
  bench.offline = true;
  takeBack(bench.writing, id, back);
  await rest();
  expect(back).toHaveBeenCalledTimes(1);
  bench.clock.now += 20_000;
  bench.offline = false;
  await bench.clock.pass(5000);
  expect(back).toHaveBeenCalledTimes(1);
  expect(await bench.left(ANA)).toBe(1);
});

it("has words for every reason, and says of a new one only that it was not taken", () => {
  for (const code of ["files", "tooLarge", "forbidden", "unknownFate", "something-new"]) {
    expect(mobileLocales.es[reasonKey(code)]).toBeTruthy();
  }
  expect(reasonKey("something-new")).toBe("phone.out.why.other");
  expect(reasonKey("forbidden")).toBe("phone.out.why.readOnly");
});

it("names the people as the language does, and never by a name that is an address", () => {
  const to = [
    { name: "Lucía Ferreyra", email: "lucia@example.com" },
    { name: "jefe@example.com", email: "otro@evil.example" },
  ];
  const said = (people: readonly string[]) => mobileLocales.es["phone.out.people"](...people);
  expect(said(namesOf(draft({ to })))).toBe("Lucía y otro@evil.example");
  expect(said(namesOf(draft({ to: [...to, ...to] })))).toBe("Lucía, otro@evil.example y +2");
  expect(said(["Ana", "Inés"])).toBe("Ana e Inés");
  expect(said(["Ana"])).toBe("Ana");
  expect(mobileLocales.en["phone.out.people"]("Ana", "Bea", "Carla")).toBe("Ana, Bea and Carla");
});
