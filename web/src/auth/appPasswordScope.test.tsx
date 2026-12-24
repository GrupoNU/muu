import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, apiErrorFromResponse } from "@muu/core/api/errors";
import { JmapClient, type JmapSession } from "@muu/core/api/jmap";
import { BrandingProvider } from "../branding/BrandingProvider";
import { MUU_DEFAULT_BRANDING } from "@muu/core/branding/branding";
import { I18nProvider } from "../i18n/I18nProvider";
import { en, es } from "@muu/core/i18n/strings";
import { LoginScreen } from "../screens/login/LoginScreen";
import { jsonResponse, recordingFetch } from "@muu/core/testing/delegatedFetch";
import { countRows, openDatabase, request, STORE_OUTBOX, withTransaction } from "../offline/idb";
import { hasKeptData, keepDataFor, KEPT_OUTBOX_TTL_MS } from "../offline/keptData";
import { FakeIndexedDB, installKeyRange } from "../test/fakeIndexedDB";
import { AuthProvider, useAuth } from "./AuthProvider";
import type { SessionStorageLike } from "./session";

/**
 * An app password that lacks mail, sending or filters is refused with a 403
 * `{code: "appPasswordScope"}` AFTER it was proven correct (internal/jmaphttp
 * auth.go). The client says which password to use, and a session that starts
 * receiving it — the ones open when the server learned to tell — goes back to
 * the login form with that message instead of failing request by request.
 */

function refusal(): Response {
  return jsonResponse(
    403,
    JSON.stringify({ type: "about:blank", status: 403, code: "appPasswordScope", detail: "x" }),
  );
}

function storageWith(seed?: string): SessionStorageLike & { value: () => string | undefined } {
  let value = seed;
  return {
    getItem: () => value ?? null,
    setItem: (_key: string, next: string) => {
      value = next;
    },
    removeItem: () => {
      value = undefined;
    },
    value: () => value,
  };
}

const stored = JSON.stringify({ kind: "basic", username: "ana@acme.example", password: "pw" });

function Status(): React.JSX.Element {
  const { state } = useAuth();
  return (
    <span data-testid="status">
      {state.status}/{state.status === "anonymous" ? (state.error?.kind ?? "") : ""}
    </span>
  );
}

describe("an app password that is not enough", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
  });

  it("is told apart from a mailbox that is not provisioned", async () => {
    expect((await apiErrorFromResponse(refusal())).kind).toBe("app-password-scope");
  });

  it("reaches the provider through its own hook, not the wrong-host one", async () => {
    const onWrongHost = vi.fn();
    const onAppPasswordRefused = vi.fn();
    const { fetchImpl } = recordingFetch(refusal);
    const client = new JmapClient(
      { username: "ana@acme.example", password: "pw" },
      { fetchImpl, onWrongHost, onAppPasswordRefused },
    );
    await expect(client.fetchSession()).rejects.toMatchObject({ kind: "app-password-scope" });
    expect(onAppPasswordRefused).toHaveBeenCalledTimes(1);
    expect(onWrongHost).not.toHaveBeenCalled();
  });

  it.each([
    ["en" as const, en],
    ["es" as const, es],
  ])("says which password to use, in %s", async (locale, strings) => {
    const user = userEvent.setup();
    render(
      <I18nProvider locale={locale}>
        <BrandingProvider branding={MUU_DEFAULT_BRANDING}>
          <AuthProvider
            skipRestore
            storage={storageWith()}
            authenticateImpl={() => apiErrorFromResponse(refusal()).then((e) => Promise.reject(e))}
          >
            <LoginScreen />
          </AuthProvider>
        </BrandingProvider>
      </I18nProvider>,
    );
    await user.type(screen.getByLabelText(strings["login.emailLabel"]), "ana@acme.example");
    await user.type(screen.getByLabelText(strings["login.passwordLabel"]), "pw");
    await user.click(screen.getByRole("button", { name: strings["login.submit"] }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(strings["error.appPasswordScope.title"]);
    expect(alert).toHaveTextContent(strings["error.appPasswordScope.body"]);
  });

  it("keeps the reason and the local data when it is found on reload", async () => {
    const storage = storageWith(stored);
    const wipe = vi.fn(() => Promise.resolve());
    render(
      <AuthProvider
        storage={storage}
        authenticateImpl={() => Promise.reject(new ApiError("app-password-scope", "x", { status: 403 }))}
        wipeImpl={wipe}
      >
        <Status />
      </AuthProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("status").textContent).toBe("anonymous/app-password-scope");
    });
    expect(storage.value()).toBeUndefined();
    expect(wipe).not.toHaveBeenCalled();
  });
});

function Session({ as }: { readonly as: string }): React.JSX.Element {
  const { state, signIn, signOut, onAppPasswordRefused } = useAuth();
  return (
    <div>
      <Status />
      <span data-testid="who">{state.status === "authenticated" ? state.username : ""}</span>
      <button
        type="button"
        onClick={() => {
          onAppPasswordRefused(new ApiError("app-password-scope", "x", { status: 403 }));
        }}
      >
        refuse
      </button>
      <button type="button" onClick={() => void signIn({ username: as, password: "another" })}>
        signIn
      </button>
      <button type="button" onClick={signOut}>
        signOut
      </button>
    </div>
  );
}

/**
 * The data kept on the device belongs to the person who was refused. Losing it
 * would lose mail they already pressed Send on; showing it to whoever signs in
 * next would be worse. The rules are `offline/keptData.test.ts`'s; here, that
 * the sign-in flow and the form apply them.
 */
describe("the local data after an app password is refused mid-session", () => {
  let restoreKeyRange: () => void;
  let factory: IDBFactory;

  beforeEach(async () => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    restoreKeyRange = installKeyRange();
    factory = new FakeIndexedDB() as unknown as IDBFactory;
    vi.stubGlobal("indexedDB", factory);
    const db = await openDatabase(factory);
    if (db === undefined) throw new Error("open failed");
    await withTransaction(db, [STORE_OUTBOX], "readwrite", (tx) =>
      request(tx.objectStore(STORE_OUTBOX).put({ id: "q1", accountId: "acc-ana" })),
    );
  });
  afterEach(() => {
    restoreKeyRange();
    vi.unstubAllGlobals();
  });

  const unsent = (): Promise<number | undefined> => countRows(factory, STORE_OUTBOX);
  const sessionOf = (accountId: string): JmapSession =>
    ({
      capabilities: {},
      accounts: {},
      primaryAccounts: { "urn:ietf:params:jmap:mail": accountId },
      username: "x",
      apiUrl: "/jmap/api",
      downloadUrl: "",
      uploadUrl: "",
      eventSourceUrl: "",
      state: "s1",
    });

  async function refusedThenSignIn(as: string): Promise<{ wipe: ReturnType<typeof vi.fn>; user: ReturnType<typeof userEvent.setup> }> {
    const wipe = vi.fn(() => Promise.resolve());
    const user = userEvent.setup();
    render(
      <AuthProvider
        storage={storageWith(stored)}
        authenticateImpl={(credential) =>
          Promise.resolve({
            client: {} as never,
            session: sessionOf(
              "username" in credential && credential.username.toLowerCase().startsWith("ana") ? "acc-ana" : "acc-luis",
            ),
          })
        }
        wipeImpl={wipe}
      >
        <Session as={as} />
      </AuthProvider>,
    );
    await waitFor(() => { expect(screen.getByTestId("who").textContent).toBe("ana@acme.example"); });
    await user.click(screen.getByRole("button", { name: "refuse" }));
    expect(screen.getByTestId("status").textContent).toBe("anonymous/app-password-scope");
    expect(await unsent()).toBe(1);
    await user.click(screen.getByRole("button", { name: "signIn" }));
    await waitFor(() => { expect(screen.getByTestId("who").textContent).toBe(as); });
    return { wipe, user };
  }

  it("is still there for the same mailbox", async () => {
    const { wipe, user } = await refusedThenSignIn("Ana@Acme.example");
    expect(await unsent()).toBe(1);
    expect(wipe).not.toHaveBeenCalled();
    // And from then on it is an ordinary session: signing out erases.
    await user.click(screen.getByRole("button", { name: "signOut" }));
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it("is gone by the time another mailbox's session is on screen", async () => {
    await refusedThenSignIn("luis@acme.example");
    expect(await unsent()).toBe(0);
  });

  it("expires on a sign-in form nobody uses", async () => {
    keepDataFor("ana@acme.example", { now: () => Date.now() - KEPT_OUTBOX_TTL_MS });
    render(<AuthProvider storage={storageWith()}><Status /></AuthProvider>);
    await waitFor(async () => { expect(await unsent()).toBe(0); });
    expect(hasKeptData()).toBe(false);
  });

  function form(): void {
    render(
      <I18nProvider locale="es">
        <BrandingProvider branding={MUU_DEFAULT_BRANDING}>
          <AuthProvider skipRestore storage={storageWith()}>
            <LoginScreen />
          </AuthProvider>
        </BrandingProvider>
      </I18nProvider>,
    );
  }

  it("can be erased from the form by someone else, who is told what is lost", async () => {
    const user = userEvent.setup();
    keepDataFor("ana@acme.example");
    form();
    // It does not say whose mail it is.
    expect(document.body.textContent).not.toContain("ana@");
    await user.click(screen.getByRole("button", { name: "No soy yo" }));
    const dialog = await screen.findByRole("dialog", { hidden: true });
    expect(dialog).toHaveTextContent("1 mensaje que todavía no se envió");

    // Changing one's mind changes nothing.
    await user.click(within(dialog).getByRole("button", { name: es["dialog.cancel"], hidden: true }));
    expect(await unsent()).toBe(1);

    await user.click(screen.getByRole("button", { name: "No soy yo" }));
    await user.click(
      within(await screen.findByRole("dialog", { hidden: true })).getByRole("button", { name: "Borrar", hidden: true }),
    );
    expect(await screen.findByText(es["login.kept.erased"])).toBeInTheDocument();
    expect(await unsent()).toBe(0);
    expect(screen.queryByRole("button", { name: "No soy yo" })).toBeNull();
  });

  it("is not mentioned when nothing is kept", () => {
    form();
    expect(screen.queryByRole("button", { name: "No soy yo" })).toBeNull();
  });
});

/*
 * The hook is optional, so a place that builds a client and forgets it
 * compiles: the refusal would then fail request by request, with no message.
 */
describe("every client of a signed-in session", () => {
  it.each(["src/App.tsx", "src/screens/mail/MailScreen.tsx"])("%s hands over the hook", (file) => {
    const source = readFileSync(resolve(process.cwd(), file), "utf8");
    const built = [...source.matchAll(/new JmapClient\(credential, \{([^}]*)\}/g)];
    expect(built.length).toBeGreaterThan(0);
    for (const [, options] of built) expect(options).toContain("onAppPasswordRefused");
  });
});
