import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MuuApp } from "../../App";

describe("the address of a QR code, opened in a browser", () => {
  const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}", { status: 404 })));

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchSpy);
    window.history.replaceState(null, "", "/pair#v=1&c=the-secret");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("says to scan from the app, and lets go of the code", async () => {
    render(<MuuApp />);
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(/app/i);
    expect(window.location.href).toMatch(/\/pair$/);
    expect(document.documentElement.outerHTML).not.toContain("the-secret");
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain("the-secret");
    // Not the sign-in form either: nobody should type a password because of a code.
    expect(document.querySelector("input")).toBeNull();
    expect(JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)])).not.toContain("the-secret");
  });

  it("leaves every other address alone", async () => {
    window.history.replaceState(null, "", "/mail/inbox#kept");
    render(<MuuApp />);
    await waitFor(() => {
      expect(document.querySelector('input[type="password"]')).not.toBeNull();
    });
    expect(window.location.hash).toBe("#kept");
  });
});
