import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import type * as React from "react";
import type * as ReactNative from "react-native";
import { AccessibilityInfo, Alert, Dimensions } from "react-native";

import type { PressedKey } from "../modules/muu-keys";
import ComposeRoute from "./app/compose";
import ConversationScreen from "./app/conversation";
import ListScreen from "./app/index";
import KeyboardScreen from "./app/settings/keyboard";
import { setCursor } from "./keyboard/cursor";
import { keys } from "./keyboard/useKeys";
import type { MailStore } from "./state/mailStore";
import { openStore, renderWith } from "./test/render";

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), dismissAll: jest.fn(), canDismiss: () => true };
let mockParams: Record<string, string> = {};
jest.mock("expo-router", () => {
  const { useEffect } = jest.requireActual<{ useEffect: (effect: () => unknown, inputs: unknown[]) => void }>("react");
  return {
    useIsFocused: () => true,
    useRouter: () => mockRouter,
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (effect: () => unknown) => { useEffect(effect, [effect]); },
  };
});
jest.mock("expo-network", () => ({ useNetworkState: () => ({ isConnected: true }) }));
jest.mock("expo-localization", () => ({
  useLocales: () => [{ languageTag: "es-AR" }],
  useCalendars: () => [{ uses24hourClock: true }],
}));
jest.mock("@shopify/flash-list", () => {
  const { FlatList } = jest.requireActual<typeof ReactNative>("react-native");
  const { useImperativeHandle, createElement } = jest.requireActual<typeof React>("react");
  return {
    FlashList: ({ ref, ...props }: ReactNative.FlatListProps<unknown> & { readonly ref: unknown }) => {
      useImperativeHandle(ref as never, () => ({ computeVisibleIndices: () => ({ startIndex: 0, endIndex: 3 }), scrollToIndex: mockScroll }));
      return createElement(FlatList, props);
    },
  };
});
const mockScroll = jest.fn(() => Promise.resolve());

let store: MailStore;
beforeEach(async () => {
  jest.clearAllMocks();
  mockParams = {};
  setCursor(undefined);
  Dimensions.set({ window: { width: 412, height: 892, scale: 2, fontScale: 1 } });
  jest.spyOn(AccessibilityInfo, "getRecommendedTimeoutMillis").mockResolvedValue(8000);
  store = await openStore();
});

const CODES: Readonly<Record<string, Partial<PressedKey>>> = {
  "#": { code: "Digit3", shiftKey: true }, "*": { code: "Digit8", shiftKey: true }, "?": { code: "Slash", shiftKey: true }, "]": { code: "BracketRight" },
  "/": { code: "Slash" }, _: { code: "Minus", shiftKey: true }, ".": { code: "Period" },
};
const press = (...names: readonly string[]): Promise<void> =>
  act(async () => {
    for (const name of names) {
      const known = CODES[name] ?? { code: name === "Enter" ? name : `Key${name.toUpperCase()}`, shiftKey: name.length === 1 && name !== name.toLowerCase() };
      keys.press({ key: name, code: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...known });
    }
    await Promise.resolve();
  });
const rows = () => store.getState().list.rows;

describe("on the list", () => {
  it("shows nothing until a key is pressed, and then where it is", async () => {
    await renderWith(store, <ListScreen />);
    expect(screen.queryByTestId("mail-row-current")).toBeNull();
    await press("j", "j", "k", "j");
    expect(screen.getAllByTestId("mail-row-current")).toHaveLength(1);
    await press("Enter");
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: "/conversation", params: { account: rows()[1]!.account, email: rows()[1]!.latest.id } });
    await press("j", "j");
    expect(mockScroll).toHaveBeenCalledWith({ index: 3, viewPosition: 1 });
  });

  it("archives where it is, goes on with the next one, and takes back the last thing", async () => {
    await renderWith(store, <ListScreen />);
    const [first, second] = rows();
    await press("j", "e");
    await waitFor(() => { expect(rows()[0]?.key).toBe(second!.key); });
    await press("s");
    await waitFor(() => { expect(rows()[0]?.messages.some(({ keywords }) => keywords?.$flagged === true)).toBe(true); });
    // The star, and then nothing: only the last thing is taken back.
    await press("z");
    await waitFor(() => { expect(rows()[0]?.messages.some(({ keywords }) => keywords?.$flagged === true)).toBe(false); });
    expect(rows().some(({ key }) => key === first!.key)).toBe(false);
  });

  it("does nothing to nobody when no key said where", async () => {
    await renderWith(store, <ListScreen />);
    const before = rows();
    await press("e", "#", "Enter", "x");
    expect(rows()).toBe(before);
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it("selects by what they are, and acts on all of them", async () => {
    await renderWith(store, <ListScreen />);
    await press("*", "u");
    const unread = store.selectedRows();
    expect(unread.length).toBeGreaterThan(0);
    await press("I");
    await waitFor(() => { expect(rows().every(({ messages }) => messages.every(({ keywords }) => keywords?.$seen === true))).toBe(true); });
    await press("*", "a", "*", "n");
    expect(store.selectedRows()).toEqual([]);
  });

  it("goes to a folder, writes, and looks for mail", async () => {
    await renderWith(store, <ListScreen />);
    await press("g", "t");
    const trash = store.mailboxes(store.getState().active!).find(({ role }) => role === "trash")!;
    expect(store.getState().view).toEqual({ kind: "mailbox", mailboxId: trash.id });
    await press("c", "/", "?");
    expect(mockRouter.push.mock.calls).toEqual([["/compose"], ["/search"], ["/settings/keyboard"]]);
  });

  it("asks before erasing what is in Trash, as a finger does", async () => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
    const trash = store.mailboxes(store.getState().active!).find(({ role }) => role === "trash")!;
    await store.act("delete", rows().slice(0, 1));
    await store.show({ kind: "mailbox", mailboxId: trash.id });
    await renderWith(store, <ListScreen />);
    expect(rows().length).toBeGreaterThan(0);
    await press("j", "#");
    expect(alert).toHaveBeenCalled();
  });

  it("obeys the preference of the account", async () => {
    await store.setPreference(store.getState().active!, { keyboardShortcuts: false });
    await renderWith(store, <ListScreen />);
    await press("c", "j");
    expect(mockRouter.push).not.toHaveBeenCalled();
    await press("/");
    expect(mockRouter.push).toHaveBeenCalledWith("/search");
  });
});

it("in a conversation answers it, goes to the next one, and archives it on the way", async () => {
  const [first, second] = rows();
  mockParams = { account: first!.account, email: first!.latest.id };
  await renderWith(store, <ConversationScreen />);
  await screen.findByRole("button", { name: "Reenviar" });
  await press("A");
  expect(mockRouter.push).toHaveBeenCalledWith({ pathname: "/compose", params: expect.objectContaining({ account: first!.account, intent: "replyAll" }) });
  const next = { pathname: "/conversation", params: { account: second!.account, email: second!.latest.id } };
  await press("j");
  expect(mockRouter.replace).toHaveBeenLastCalledWith(next);
  await press("]");
  expect(mockRouter.replace).toHaveBeenCalledTimes(2);
  await waitFor(() => { expect(rows().some(({ key }) => key === first!.key)).toBe(false); });
  await press("u");
  expect(mockRouter.back).toHaveBeenCalled();
});

it("where somebody writes, Ctrl and Enter ask for the same as the button", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  await renderWith(store, <ComposeRoute />);
  await screen.findByLabelText("Asunto");
  const chord = (code: string, shiftKey: boolean): Promise<void> => act(() => { keys.press({ key: code, code, ctrlKey: true, metaKey: false, altKey: false, shiftKey, repeat: false }); });
  await chord("KeyB", true);
  expect(screen.getByLabelText("Cco")).toBeTruthy();
  await chord("Enter", false);
  expect(alert).toHaveBeenCalledWith("¿Enviarlo sin asunto?", undefined, expect.anything());
});

it("lists what they do, and turns them off for the account", async () => {
  await renderWith(store, <KeyboardScreen />);
  expect(screen.getByText("Archivar")).toBeTruthy();
  // What the phone does not have is not promised.
  expect(screen.queryByText("Mensaje siguiente de esta conversación")).toBeNull();
  await fireEvent(screen.getByRole("switch", { name: "Atajos de teclado" }), "valueChange", false);
  await waitFor(() => { expect(store.getState().mail[store.getState().active!]?.shortcuts).toBe(false); });
});
