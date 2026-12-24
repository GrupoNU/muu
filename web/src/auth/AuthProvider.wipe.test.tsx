import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@muu/core/api/errors";
import type { JmapClient, JmapSession } from "@muu/core/api/jmap";
import { AuthProvider, useAuth } from "./AuthProvider";
import { jsonResponse, recordingFetch } from "@muu/core/testing/delegatedFetch";
import type { SessionStorageLike } from "./session";

/**
 * AUTH-6 / CONT-4: every way a session ENDS erases the account's local data.
 *
 * The provider is the one place all of those endings pass through — a
 * deliberate sign-out, a 401 from any request, a delegated session that is
 * expired, revoked or unrenewable, a stored credential the server now refuses
 * — so the wipe hangs off it rather than off each screen that can trigger one.
 * The wipe itself is `offline/wipe.ts`, tested there; these tests pin that it
 * is CALLED, and that it is not called when no session ended.
 */

const SESSION_TOKEN = "mds1_9vXk2Qm7Lp4Rt8Wz1Yc3Nb6Hd0Jf5Sg2Va7Ke4Mu9Xq1Zr"; // secret-guard:allow — synthetic test token

const FAKE_SESSION = {
  capabilities: {},
  accounts: {},
  primaryAccounts: { "urn:ietf:params:jmap:mail": "a1" },
  username: "ana@example.test",
  apiUrl: "/jmap/api",
  downloadUrl: "/jmap/download/{accountId}/{blobId}",
  uploadUrl: "/jmap/upload/{accountId}",
  eventSourceUrl: "/jmap/eventsource",
  state: "s1",
} as unknown as JmapSession;

function memoryStorage(seed?: string): SessionStorageLike {
  let value = seed;
  return {
    getItem: () => value ?? null,
    setItem: (_key: string, next: string) => {
      value = next;
    },
    removeItem: () => {
      value = undefined;
    },
  };
}

const basicStored = (): SessionStorageLike =>
  memoryStorage(JSON.stringify({ kind: "basic", username: "ana@example.test", password: "pw" }));

function bearerStored(overrides: Record<string, unknown> = {}): SessionStorageLike {
  return memoryStorage(
    JSON.stringify({
      kind: "bearer",
      username: "expo@eventos.example.test",
      token: SESSION_TOKEN,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      renewAfter: new Date(Date.now() + 1_800_000).toISOString(),
      absoluteExpiresAt: new Date(Date.now() + 6 * 24 * 3_600_000).toISOString(),
      readOnly: false,
      ...overrides,
    }),
  );
}

function succeeding(): never {
  return (() =>
    Promise.resolve({ client: {} as unknown as JmapClient, session: FAKE_SESSION })) as never;
}

function refusing(): never {
  return (() => Promise.reject(new ApiError("invalid-credentials", "nope"))) as never;
}

function Probe(): React.JSX.Element {
  const { state, signIn, signOut, onUnauthorized } = useAuth();
  return (
    <div>
      <span data-testid="status">{state.status}</span>
      <button type="button" onClick={signOut}>
        signOut
      </button>
      <button type="button" onClick={onUnauthorized}>
        force401
      </button>
      <button
        type="button"
        onClick={() => void signIn({ username: "ana@example.test", password: "wrong" })}
      >
        signIn
      </button>
    </div>
  );
}

async function signedIn(status = "authenticated"): Promise<void> {
  await waitFor(() => {
    expect(screen.getByTestId("status").textContent).toBe(status);
  });
}

function press(name: string): void {
  act(() => {
    screen.getByRole("button", { name }).click();
  });
}

describe("ending a session wipes the account's local data", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
  });

  it("on a deliberate sign-out (Basic)", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    render(
      <AuthProvider storage={basicStored()} authenticateImpl={succeeding()} wipeImpl={wipe}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn();
    expect(wipe).not.toHaveBeenCalled();

    press("signOut");

    await signedIn("anonymous");
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("on a deliberate sign-out (delegated)", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    const { fetchImpl } = recordingFetch(() => jsonResponse(204, ""));
    render(
      <AuthProvider
        storage={bearerStored()}
        authenticateImpl={succeeding()}
        fetchImpl={fetchImpl}
        wipeImpl={wipe}
      >
        <Probe />
      </AuthProvider>,
    );
    await signedIn();

    press("signOut");

    await signedIn("link-dead");
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("on a 401 from any request (Basic: back to the login form)", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    render(
      <AuthProvider storage={basicStored()} authenticateImpl={succeeding()} wipeImpl={wipe}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn();

    press("force401");

    await signedIn("anonymous");
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("on a 401 under a delegated session", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    render(
      <AuthProvider storage={bearerStored()} authenticateImpl={succeeding()} wipeImpl={wipe}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn();

    press("force401");

    await signedIn("link-dead");
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("when a stored delegated session is past its absolute lifetime", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    render(
      <AuthProvider
        storage={bearerStored({ absoluteExpiresAt: new Date(Date.now() - 1_000).toISOString() })}
        authenticateImpl={succeeding()}
        wipeImpl={wipe}
      >
        <Probe />
      </AuthProvider>,
    );
    await signedIn("link-dead");
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("when a renewal is refused (the session was revoked)", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(401, JSON.stringify({ status: 401, detail: "invalid session" })),
    );
    render(
      <AuthProvider
        storage={bearerStored({ renewAfter: new Date(Date.now() - 1_000).toISOString() })}
        authenticateImpl={succeeding()}
        fetchImpl={fetchImpl}
        wipeImpl={wipe}
      >
        <Probe />
      </AuthProvider>,
    );
    await signedIn("link-dead");
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("when a stored Basic credential is now refused (password changed)", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    render(
      <AuthProvider storage={basicStored()} authenticateImpl={refusing()} wipeImpl={wipe}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn("anonymous");
    expect(wipe).toHaveBeenCalledTimes(1);
  });
});

describe("no session ended, nothing wiped", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
  });

  it("a mistyped password on the login form erases nothing", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    render(
      <AuthProvider storage={memoryStorage()} authenticateImpl={refusing()} wipeImpl={wipe}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn("anonymous");

    press("signIn");

    await waitFor(() => {
      expect(screen.getByTestId("status").textContent).toBe("anonymous");
    });
    expect(wipe).not.toHaveBeenCalled();
  });

  it("a restore that fails on the network keeps the offline cache (offline boot needs it)", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    const offline = (() =>
      Promise.reject(new ApiError("network", "offline"))) as never;
    render(
      <AuthProvider storage={basicStored()} authenticateImpl={offline} wipeImpl={wipe}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn("anonymous");
    expect(wipe).not.toHaveBeenCalled();
  });

  /*
   * After a restart the server signs an office in a few at a time and tells the
   * rest to come back in a few seconds. For them nothing happened: the session
   * waits, and is there when its turn comes.
   */
  const busyThen = (failures: readonly ApiError[]): { impl: never; calls: () => number } => {
    let calls = 0;
    const impl = (() => {
      const failure = failures[calls];
      calls += 1;
      return failure !== undefined
        ? Promise.reject(failure)
        : Promise.resolve({ client: {} as unknown as JmapClient, session: FAKE_SESSION });
    }) as never;
    return { impl, calls: () => calls };
  };
  const busy = new ApiError("rate-limited", "busy", { status: 429, retryAfterSeconds: 5 });
  const down = new ApiError("server-error", "down", { status: 503 });
  const offline = new ApiError("network", "offline");

  it.each([
    ["password", basicStored, [busy, busy, busy, busy, down, offline, busy]],
    ["delegated", bearerStored, [busy, busy, busy, busy, down, offline, busy]],
  ] as const)("a %s session waits for a busy server, however long it takes", async (_, stored, failures) => {
    const wipe = vi.fn(() => Promise.resolve());
    const waits: number[] = [];
    let status = "";
    const seen: string[] = [];
    const storage = stored();
    const before = storage.getItem("");
    const { impl, calls } = busyThen(failures);
    render(
      <AuthProvider
        storage={storage}
        authenticateImpl={impl}
        wipeImpl={wipe}
        pauseImpl={(ms) => {
          waits.push(ms);
          status = screen.getByTestId("status").textContent ?? "";
          seen.push(status);
          expect(storage.getItem("")).toBe(before);
          return Promise.resolve();
        }}
      >
        <Probe />
      </AuthProvider>,
    );
    await signedIn("authenticated");
    expect(calls()).toBe(failures.length + 1);
    // Never the form, never the dead link, and nothing erased.
    expect(new Set(seen)).toEqual(new Set(["restoring"]));
    expect(wipe).not.toHaveBeenCalled();
    // As long as it was told, and not all clients at the same instant.
    expect(waits[0]).toBeGreaterThanOrEqual(5_000);
    expect(waits[0]).toBeLessThanOrEqual(7_500);
  });

  it("stops waiting when the answer is about the credential", async () => {
    const wipe = vi.fn(() => Promise.resolve());
    const { impl } = busyThen([busy, new ApiError("invalid-credentials", "nope", { status: 401 })]);
    render(
      <AuthProvider storage={basicStored()} authenticateImpl={impl} wipeImpl={wipe} pauseImpl={() => Promise.resolve()}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn("anonymous");
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("stops trying when the app goes away", async () => {
    let calls = 0;
    const always = (() => {
      calls += 1;
      return Promise.reject(busy);
    }) as never;
    let release = (): void => undefined;
    const { unmount } = render(
      <AuthProvider
        storage={basicStored()}
        authenticateImpl={always}
        wipeImpl={() => Promise.resolve()}
        pauseImpl={() =>
          new Promise((resolve) => {
            release = resolve;
          })
        }
      >
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => {
      expect(calls).toBe(1);
    });
    unmount();
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
  });

  it("a link that could not be judged leaves the tab's own session and data alone", async () => {
    window.history.replaceState({}, "", `/auth/delegated#token=${SESSION_TOKEN}`);
    const wipe = vi.fn(() => Promise.resolve());
    const storage = basicStored();
    const before = storage.getItem("");
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(429, JSON.stringify({ reason: "wait" }), { "Retry-After": "30" }),
    );
    render(
      <AuthProvider storage={storage} authenticateImpl={succeeding()} fetchImpl={fetchImpl} wipeImpl={wipe}>
        <Probe />
      </AuthProvider>,
    );
    await signedIn("link-dead");
    expect(storage.getItem("")).toBe(before);
    expect(wipe).not.toHaveBeenCalled();
  });
});
