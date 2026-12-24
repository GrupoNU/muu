import type { JmapSession } from "@muu/core/api/jmap";

import { accountKey, accountsOf, readCode, SIGN_IN_STATUSES, type SignIn } from "./accounts";

const signIn: SignIn = { id: "s1", server: "https://mail.example.com", status: "active" };

const session = {
  accounts: {
    shared: { name: "support@example.com", isPersonal: false, isReadOnly: false, accountCapabilities: {} },
    own: { name: "ana@example.com", isPersonal: true, isReadOnly: false, accountCapabilities: {} },
  },
  primaryAccounts: { "urn:ietf:params:jmap:mail": "own" },
  username: "ana@example.com",
} as unknown as JmapSession;

describe("a sign-in is not an account (A-M7)", () => {
  it("opens every account of the session, the primary one first", () => {
    const accounts = accountsOf(signIn, session, { primary: "#111418", name: "Example" });
    expect(accounts.map((a) => [a.ref.accountId, a.name, a.address])).toEqual([
      ["own", "Example", "ana@example.com"],
      ["shared", "support@example.com", "support@example.com"],
    ]);
  });

  it("keys an account by server, sign-in and id together", () => {
    const base = { server: "https://a.example", signInId: "1", accountId: "x" };
    const keys = [
      accountKey(base),
      accountKey({ ...base, server: "https://b.example" }),
      accountKey({ ...base, signInId: "2" }),
      accountKey({ ...base, accountId: "y" }),
      accountKey({ ...base, signInId: "1|x", accountId: "" }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("an account key", () => {
  it("survives a trip through a route, which decodes what it carries", () => {
    const key = accountKey({ server: "https://a.example:8443", signInId: "50%", accountId: "a~41 ñ" });
    expect(decodeURIComponent(key)).toBe(key);
    expect(key).not.toBe(
      accountKey({ server: "https://a.example:8443", signInId: "50%", accountId: "a%41 ñ" }),
    );
  });
});

describe("codes from the server (A-M8)", () => {
  it("keeps the ones it knows and never guesses the others", () => {
    expect(readCode(SIGN_IN_STATUSES, "suspended")).toBe("suspended");
    for (const raw of ["paused", "", undefined, 3, null]) {
      expect(readCode(SIGN_IN_STATUSES, raw)).toBe("unknown");
    }
  });
});
