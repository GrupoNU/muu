import { AppState, Platform, type AppStateStatus } from "react-native";

import { openPage } from "./browser";
import { NO_BROWSER, NOT_OPENED } from "./signIns";

const PAGE = "https://mail.example.com/oauth/authorize?x=1";
const BACK = "com.example.muu:/oauth/callback";

const mockOpen = jest.fn<Promise<unknown>, [string, unknown]>();
const mockLinks = new Set<(event: { url: string }) => void>();
const mockStates = new Set<(state: AppStateStatus) => void>();
const mockListen = <T,>(all: Set<T>, one: T): { remove: () => void } => {
  all.add(one);
  return { remove: () => void all.delete(one) };
};

jest.mock("expo-web-browser", () => ({ openBrowserAsync: (url: string, options: unknown) => mockOpen(url, options) }));
jest.mock("expo-linking", () => ({
  addEventListener: (_type: string, listener: (event: { url: string }) => void) => mockListen(mockLinks, listener),
}));
const state = (next: AppStateStatus): void => {
  AppState.currentState = next;
  for (const listener of mockStates) listener(next);
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.replaceProperty(Platform, "OS", "android");
  jest
    .spyOn(AppState, "addEventListener")
    .mockImplementation((_type, listener) => mockListen(mockStates, listener as (state: AppStateStatus) => void) as never);
  AppState.currentState = "active";
  mockOpen.mockReset().mockResolvedValue({ type: "opened" });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  // Whatever happened, nobody is left listening.
  expect(mockLinks.size + mockStates.size).toBe(0);
});

describe("the page, on Android", () => {
  it("comes back with the answer, which may arrive after the app does", async () => {
    const page = openPage(PAGE, BACK);
    state("background");
    state("active");
    jest.advanceTimersByTime(500);
    for (const listener of mockLinks) listener({ url: "com.example.muu:/other" });
    for (const listener of mockLinks) listener({ url: `${BACK}?code=1` });
    expect(await page).toBe(`${BACK}?code=1`);
  });

  it("belongs to the app's own task, so that an old one never comes up instead", async () => {
    const page = openPage(PAGE, BACK);
    expect(mockOpen).toHaveBeenCalledWith(PAGE, expect.objectContaining({ createTask: false }));
    state("background");
    state("active");
    jest.advanceTimersByTime(2000);
    expect(await page).toBeUndefined();
  });

  it("ends the wait when the person had left before it could open", async () => {
    state("background");
    const page = openPage(PAGE, BACK);
    state("active");
    jest.advanceTimersByTime(2000);
    expect(await page).toBeUndefined();
  });

  it("says why it could not open", async () => {
    mockOpen.mockRejectedValue(Object.assign(new Error("x"), { code: "ERR_NO_MATCHING_ACTIVITY" }));
    await expect(openPage(PAGE, BACK)).rejects.toMatchObject({ code: NO_BROWSER });
    mockOpen.mockRejectedValue(Object.assign(new Error("x"), { code: "ERR_MISSING_ACTIVITY" }));
    await expect(openPage(PAGE, BACK)).rejects.toMatchObject({ code: NOT_OPENED });
  });
});
