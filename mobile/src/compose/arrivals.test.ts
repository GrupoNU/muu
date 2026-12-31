import { OUTSIDE_MOST } from "@muu/core/mail/mailto";

import { FakeDoor } from "../test/door";
import { ANA, rest, SendingBench } from "../test/writing";
import { Arrivals, messageOf, type Arrival } from "./arrivals";
import { newMessage } from "./quote";

let bench: SendingBench;
let door: FakeDoor;
let arrivals: Arrivals;
beforeEach(async () => {
  bench = await SendingBench.open();
  door = new FakeDoor(bench.disk);
  arrivals = new Arrivals(door);
});

/** What the screen does when somebody opens it. */
async function open(id: string): Promise<void> {
  arrivals.show(id);
  await bench.writing.begin(newMessage({ account: ANA, id, now: bench.clock.now, newId: () => id, identities: [], ownAddresses: [], signature: undefined }).draft);
  void arrivals.fill(id, bench.writing, bench.files);
  await rest();
}
const draft = (id: string) => bench.writing.find(id)!;
const blank: Arrival = { id: "x", link: "", to: [], cc: [], bcc: [], subject: "", text: "", files: [], refused: 0, cut: false };

describe("what it says", () => {
  it("is the link, and the fields for what the link does not", () => {
    expect(messageOf({ ...blank, link: "mailto:a@example.com?subject=S", to: ["b@example.com"], subject: "no", text: "cuerpo" })).toEqual({
      to: ["a@example.com", "b@example.com"], cc: [], bcc: [], subject: "S", body: "cuerpo", cut: false,
    });
  });

  it("says that it was cut, here or on its way here", () => {
    expect(messageOf({ ...blank, cut: true }).cut).toBe(true);
    expect(messageOf({ ...blank, link: `mailto:?body=${"x".repeat(200_000)}` }).cut).toBe(true);
  });
});

describe("a message that somebody shares", () => {
  it("becomes a draft that is on the phone, and is not sent", async () => {
    door.ask("s1", { subject: "Fotos\r\nBcc: evil@example.org", text: "Hola", bcc: ["c@example.com"] });
    expect(arrivals.next()?.id).toBe("s1");
    await open("s1");
    expect(draft("s1")).toMatchObject({ subject: "Fotos Bcc: evil@example.org", body: { text: "Hola", spans: [] }, bcc: [{ name: null, email: "c@example.com" }], edits: 1 });
    expect(bench.disk.held.has("ana/s1.draft")).toBe(true);
    expect(door.closed).toEqual(["s1"]);
    expect(arrivals.next()).toBeUndefined();
    await bench.clock.pass(60 * 60_000);
    bench.writing.leave("s1");
    await rest();
    expect(await bench.submissions(ANA)).toEqual([]);
  });

  it("brings its files after its words, and is not whole until the last one", async () => {
    door.ask("s1", { text: "Hola", files: [{}, {}] });
    await open("s1");
    expect(draft("s1").body.text).toBe("Hola");
    expect(arrivals.isComing("s1")).toBe(true);
    door.bring("s1", 1, { name: "b.pdf", type: "application/pdf", text: "segundo" });
    await rest();
    expect(draft("s1").files).toEqual([]);
    door.bring("s1", 0, { name: "a.jpg", type: "image/jpeg", text: "primero" });
    await rest();
    expect(draft("s1").files.map(({ name, problem }) => [name, problem])).toEqual([["a.jpg", undefined], ["b.pdf", undefined]]);
    // Our copies were looked at for the place where they were made, as those that are picked.
    expect(bench.cleaned).toHaveLength(2);
    expect(arrivals.isComing("s1")).toBe(false);
    expect([...bench.disk.held.keys()].filter((path) => path.startsWith("arrived"))).toEqual([]);
  });

  it("does not believe the names it is given", async () => {
    door.ask("s1", { files: [{}, {}, {}] });
    await open("s1");
    door.bring("s1", 0, { name: "../../databases/mail.db", type: "x\r\nBcc: a" });
    door.bring("s1", 1, { name: "foto\u202egpj.apk", type: "image/jpeg" });
    door.bring("s1", 2, { name: "", type: "image/png" });
    await rest();
    expect(draft("s1").files.map(({ name, type, problem }) => [name, type, problem])).toEqual([
      ["mail.db", "application/octet-stream", undefined],
      ["fotogpj.apk", "image/jpeg", "blocked"],
      ["file.png", "image/png", undefined],
    ]);
  });

  it("says of each file why it is not here", async () => {
    door.ask("s1", { files: [{}, {}, {}, {}], refused: 2 });
    await open("s1");
    door.bring("s1", 0, { state: "tooLarge", name: "a.mp4", size: 9e9 });
    door.bring("s1", 1, { state: "noRoom", name: "b.mp4", size: 5 });
    door.bring("s1", 2, { state: "unreadable", name: "c.mp4" });
    door.bring("s1", 3, { name: "d.txt" });
    await rest();
    expect(draft("s1").files.map(({ problem }) => problem)).toEqual(["tooLarge", "noRoom", "unreadable", undefined]);
    expect(draft("s1").outside).toEqual({ refused: 2, isCut: false });
    // It does not leave without the person seeing them.
    expect(bench.writing.send("s1")).toBe("noRecipients");
    bench.writing.edit("s1", (one) => ({ ...one, to: [{ name: null, email: "bea@example.org" }] }));
    expect(bench.writing.send("s1")).toBe("files");
  });

  it("does not mix with another one that comes at once", async () => {
    door.ask("s1", { text: "uno", files: [{}] });
    door.ask("s2", { text: "dos", files: [{}] });
    await open("s1");
    await open("s2");
    door.bring("s2", 0, { name: "dos.txt" });
    door.bring("s1", 0, { name: "uno.txt" });
    await rest();
    expect([draft("s1"), draft("s2")].map(({ body, files }) => [body.text, files.map(({ name }) => name)])).toEqual([["uno", ["uno.txt"]], ["dos", ["dos.txt"]]]);
  });

  it("is dropped with its draft", async () => {
    door.ask("s1", { files: [{}, {}] });
    await open("s1");
    bench.writing.discard("s1");
    await rest();
    door.bring("s1", 0, { name: "a.txt" });
    await rest();
    expect(door.closed).toEqual(["s1"]);
    expect([...bench.disk.held.keys()]).toEqual([]);
  });
});

it("goes with the account that was writing it", async () => {
  door.ask("s1", { files: [{}] });
  await open("s1");
  await bench.files.erase(ANA.signInId);
  door.bring("s1", 0, { name: "a.txt" });
  await rest();
  expect(door.closed).toEqual(["s1"]);
  expect([...bench.disk.held.keys()]).toEqual([]);
});

describe("the app is closed in the middle", () => {
  const restart = async (): Promise<void> => {
    door.restart();
    await bench.kill();
    arrivals = new Arrivals(door);
  };

  it("before the draft: it is asked again, whole", async () => {
    door.ask("s1", { text: "Hola", files: [{}] });
    door.bring("s1", 0, { name: "a.txt" });
    await restart();
    expect(arrivals.next()?.id).toBe("s1");
    expect(bench.writing.find("s1")).toBeUndefined();
    await open("s1");
    expect(draft("s1").files.map(({ name }) => name)).toEqual(["a.txt"]);
    // And after another end, that it was somebody else who began it.
    await bench.kill();
    expect(draft("s1").outside).toEqual({ refused: 0, isCut: false });
  });

  it("with some files still coming: the same draft, and it says which did not", async () => {
    door.ask("s1", { text: "Hola", files: [{}, {}] });
    await open("s1");
    door.bring("s1", 0, { name: "a.txt" });
    await rest();
    await bench.writing.flush();
    bench.writing.edit("s1", (one) => ({ ...one, subject: "Ya lo cambié" }));
    await bench.writing.flush();
    await restart();
    expect(bench.writing.getState().drafts.size).toBe(1);
    await arrivals.fill("s1", bench.writing, bench.files);
    expect(draft("s1")).toMatchObject({ subject: "Ya lo cambié", body: { text: "Hola" } });
    expect(draft("s1").files.map(({ problem }) => problem)).toEqual([undefined, "unreadable"]);
    expect(door.closed).toEqual(["s1"]);
  });

  it("does not add twice what was in the draft already", async () => {
    door.ask("s1", { files: [{}, {}] });
    await open("s1");
    door.bring("s1", 0, { name: "a.txt" });
    await rest();
    // The second one got here, and nobody had time to put it in.
    door.restart();
    door.bring("s1", 1, { name: "b.txt" });
    await bench.kill();
    arrivals = new Arrivals(door);
    await arrivals.fill("s1", bench.writing, bench.files);
    expect(draft("s1").files.map(({ name, problem }) => [name, problem])).toEqual([["a.txt", undefined], ["b.txt", undefined]]);
  });

  it("does not lose what came when it looks for old drafts", async () => {
    bench.disk.held.set("arrived/s9/about", "x");
    bench.disk.held.set("nobody/d.draft", "x");
    await bench.kill();
    expect([...bench.disk.held.keys()]).toEqual(["arrived/s9/about"]);
  });
});

describe("the phone has no room left", () => {
  it("is not taken off the list until its draft is on the disk, and can be sent all the same", async () => {
    door.ask("s1", { text: "Hola", to: ["bea@example.org"], files: [{}] });
    bench.disk.broken = true;
    await open("s1");
    door.bring("s1", 0, { name: "a.txt" });
    await rest();
    expect(bench.writing.getState().unstored.has("s1")).toBe(true);
    expect(draft("s1").files.map(({ name, problem }) => [name, problem])).toEqual([["a.txt", undefined]]);
    expect(door.closed).toEqual([]);
    expect(arrivals.isComing("s1")).toBe(false);

    bench.disk.broken = false;
    bench.writing.edit("s1", (one) => ({ ...one, subject: "Ya hay lugar" }));
    await bench.writing.flush();
    await rest();
    expect(door.closed).toEqual(["s1"]);
  });

  it("and the app is closed: what came is asked again, and what was lost of it is named", async () => {
    door.ask("s1", { text: "Hola", files: [{}] });
    bench.disk.broken = true;
    await open("s1");
    door.bring("s1", 0, { name: "a.txt" });
    await rest();
    door.restart();
    await bench.kill();
    bench.disk.broken = false;
    arrivals = new Arrivals(door);
    expect(arrivals.next()?.text).toBe("Hola");
    await open("s1");
    expect(draft("s1")).toMatchObject({ body: { text: "Hola" }, files: [{ name: "a.txt", problem: "unreadable" }] });
    expect(door.closed).toEqual(["s1"]);
  });

  it("is let go when its draft is thrown away", async () => {
    door.ask("s1", { text: "Hola" });
    bench.disk.broken = true;
    await open("s1");
    expect(door.closed).toEqual([]);
    bench.writing.discard("s1");
    await rest();
    expect(door.closed).toEqual(["s1"]);
  });
});

it("finds a file that was in its place already, when nobody had time to write it down", async () => {
  door.ask("s1", { files: [{}] });
  door.bring("s1", 0, { name: "a.txt" });
  await open("s1");
  const [file] = draft("s1").files;
  await bench.writing.flush();
  // As the disk is if the app is closed between moving it and saying so.
  const known = JSON.parse(bench.disk.held.get("ana/s1.draft")!) as { files: object[] };
  bench.disk.held.set("ana/s1.draft", JSON.stringify({ ...known, files: [] }));
  bench.disk.held.set(file!.copy ?? "", "bytes");
  door.ask("s1", { files: [{ state: "here", name: "a.txt", size: 5 }] });
  await bench.kill();
  arrivals = new Arrivals(door);
  await arrivals.fill("s1", bench.writing, bench.files);
  expect(draft("s1").files).toMatchObject([{ name: "a.txt", size: 5 }]);
  expect(draft("s1").files[0]).not.toHaveProperty("problem");
});

it("keeps a link of a message in memory, with the account that reads it", () => {
  arrivals.begin("mailto:a@example.com", "key" as never);
  const next = arrivals.next();
  expect(next).toMatchObject({ link: "mailto:a@example.com", account: "key" });
  arrivals.close(next!.id);
  expect(arrivals.getState()).toEqual([]);
  expect(door.closed).toEqual([]);
});

it("keeps of a link no more than is read of it", () => {
  arrivals.begin(`mailto:a@example.com?body=${"x".repeat(5_000_000)}`, "key" as never);
  expect(arrivals.next()!.link.length).toBe(OUTSIDE_MOST.link + 1);
  expect(messageOf(arrivals.next()!)).toMatchObject({ to: ["a@example.com"], cut: true });
});

it("counts how many are on the screen, from the moment they are asked to be", async () => {
  const shown = (): number => arrivals.countShown(bench.writing.getState().open);
  door.ask("s1");
  door.ask("s2");
  expect(shown()).toBe(0);
  // Before there is a draft: many come faster than the first one opens.
  arrivals.show("s1");
  expect(shown()).toBe(1);
  await open("s1");
  await open("s2");
  expect(shown()).toBe(2);
  bench.writing.leave("s1");
  expect(shown()).toBe(1);
});
