import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MuuApp } from "./App";
import { saveSession } from "./auth/session";

/*
 * Through the real provider, client and fetch: what somebody sees who opens the
 * webmail while a restarted server lets their office in a few at a time.
 */
beforeEach(() => {
  saveSession({ username: "ana@example.test", password: "x" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

it("says it is still connecting, and does not ask for the password", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response("", { status: 429, headers: { "Retry-After": "30" } }))),
  );
  render(<MuuApp />);
  expect(await screen.findByText(/still trying to connect|seguimos intentando/i)).toBeVisible();
  expect(document.querySelector("input[type=password]")).toBeNull();
  expect(window.sessionStorage.length).toBeGreaterThan(0);
});
