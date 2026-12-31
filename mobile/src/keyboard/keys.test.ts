import type { PressedKey } from "../../modules/muu-keys";
import { Keys, type Listener } from "./keys";

const key = (code: string, change: Partial<PressedKey> = {}): PressedKey => ({
  key: code.startsWith("Key") ? code.slice(3).toLowerCase() : code,
  code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...change,
});

let time: number;
let keys: Keys;
let did: unknown[];
const all = (name = ""): Listener["doing"] =>
  Object.fromEntries(["next", "archive", "goToMailbox", "delete", "help", "focusSearch"].map((kind) => [kind, (action: unknown) => { did.push(name === "" ? action : [name, action]); }]));

beforeEach(() => {
  time = 0;
  did = [];
  keys = new Keys(() => time);
});

it("does what the table of the web says", () => {
  keys.listen({ doing: all(), enabled: true });
  // By its place, whatever the keyboard writes with it.
  keys.press(key("KeyE", { key: "у" }));
  keys.press(key("Digit3", { shiftKey: true }));
  keys.press(key("KeyG"));
  keys.press(key("KeyT"));
  expect(did).toEqual([{ kind: "archive" }, { kind: "delete" }, { kind: "goToMailbox", role: "trash" }]);
});

it("opens with Enter, as Android tells it", () => {
  keys.listen({ doing: { open: () => { did.push("open"); } }, enabled: true });
  keys.press(key("Enter"));
  expect(did).toEqual(["open"]);
});

it("forgets the first of two keys when the other does not come", () => {
  keys.listen({ doing: all(), enabled: true });
  keys.press(key("KeyG"));
  time = 5000;
  keys.press(key("KeyE"));
  expect(did).toEqual([{ kind: "archive" }]);
});

it("is only for the screen in front, and comes back with the one below", () => {
  keys.listen({ doing: all("list"), enabled: true });
  const leave = keys.listen({ doing: { next: () => { did.push("reader"); } }, enabled: true });
  keys.press(key("KeyJ"));
  // The one below archives nothing that is not seen.
  keys.press(key("KeyE"));
  leave();
  keys.press(key("KeyE"));
  expect(did).toEqual(["reader", ["list", { kind: "archive" }]]);
});

it("does not archive again because a key is held down", () => {
  keys.listen({ doing: all(), enabled: true });
  keys.press(key("KeyE", { repeat: true }));
  keys.press(key("KeyJ", { repeat: true }));
  expect(did).toEqual([{ kind: "next" }]);
});

it("off, only looks for mail", () => {
  keys.listen({ doing: all(), enabled: false });
  for (const code of ["KeyE", "KeyJ", "Slash"]) keys.press(key(code));
  expect(did).toEqual([{ kind: "focusSearch" }]);
});

it("sends with Ctrl and Enter, where somebody writes and nowhere else", () => {
  const writing = { send: () => { did.push("send"); }, cc: () => { did.push("cc"); }, bcc: () => { did.push("bcc"); } };
  const press = (): void => {
    keys.press(key("Enter", { ctrlKey: true }));
    keys.press(key("KeyC", { ctrlKey: true, shiftKey: true }));
  };
  keys.listen({ doing: all(), enabled: true });
  press();
  expect(did).toEqual([]);
  // Off or on: they are of the composer.
  keys.listen({ doing: {}, writing, enabled: false });
  press();
  expect(did).toEqual(["send", "cc"]);
});
