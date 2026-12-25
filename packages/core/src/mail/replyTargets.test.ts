import { describe, expect, it } from "vitest";

import { addressedAs, replyTargets } from "./replyTargets";

const who = (email: string, name: string | null = null) => ({ name, email });
const OWN = ["ana@example.com", "ventas@example.com"];
const emails = (chips: readonly { readonly email: string }[]) => chips.map(({ email }) => email);

const answer = (email: Parameters<typeof replyTargets>[0], all = true) => {
  const { to, cc, strangers } = replyTargets(email, OWN, all);
  return { to: emails(to), cc: emails(cc), strangers };
};

describe("who an answer goes to", () => {
  const from = [who("bea@example.org", "Bea")];
  const to = [who("Ana@Example.com"), who("carla@example.net")];
  const cc = [who("ventas@example.com"), who("bea@example.org"), who("dora@example.net")];

  it("is the sender, and with everybody the rest but oneself", () => {
    expect(answer({ from, to, cc }, false)).toEqual({ to: ["bea@example.org"], cc: [], strangers: [] });
    expect(answer({ from, to, cc })).toEqual({
      to: ["bea@example.org"],
      cc: ["carla@example.net", "dora@example.net"],
      strangers: [],
    });
  });

  it("is where the sender asks, and says when that is somewhere else", () => {
    const replyTo = [who("lista@example.net")];
    expect(answer({ from, replyTo, to, cc: [] }, false)).toEqual({ to: ["lista@example.net"], cc: [], strangers: ["lista@example.net"] });
    expect(answer({ from, replyTo: [who("BEA@example.org")], to }, false).strangers).toEqual([]);
  });

  it("names whoever is added next to the sender too, and every one of them", () => {
    const replyTo = [who("bea@example.org", "Bea"), who("soporte@example.net", "Bea"), who("bea@ex\u0430mple.org", "Bea")];
    expect(answer({ from, replyTo, to, cc: [] }, false)).toEqual({
      to: ["bea@example.org", "soporte@example.net", "bea@xn--exmple-4nf.org"],
      cc: [],
      strangers: ["soporte@example.net", "bea@xn--exmple-4nf.org"],
    });
  });

  it("is the sender when they ask for nothing, or for the reader", () => {
    expect(answer({ from, replyTo: [], to }, false).to).toEqual(["bea@example.org"]);
    expect(answer({ from, replyTo: [who("ana@example.com")], to }, false).to).toEqual(["bea@example.org"]);
  });

  it("goes on writing to the others after a message of one's own", () => {
    const mine = [who("ventas@example.com")];
    expect(answer({ from: mine, to: [who("bea@example.org"), who("ana@example.com")], cc }, false)).toEqual({
      to: ["bea@example.org"],
      cc: [],
      strangers: [],
    });
    expect(answer({ from: mine, to: from, cc }).cc).toEqual(["dora@example.net"]);
    expect(answer({ from: mine, to: [], cc: [who("dora@example.net")] }).to).toEqual(["dora@example.net"]);
  });

  it("is oneself only for a note to oneself", () => {
    expect(answer({ from: [who("ana@example.com")], to: [who("ana@example.com")] }).to).toEqual(["ana@example.com"]);
  });

  it("is nobody when the message names nobody", () => {
    expect(answer({ from: null, to: null, cc: null }, false)).toEqual({ to: [], cc: [], strangers: [] });
  });
});

it("knows which of one's addresses a message was written to", () => {
  expect(addressedAs({ from: [who("b@example.org")], to: [who("VENTAS@example.com")], cc: [] }, OWN)).toBe("ventas@example.com");
  expect(addressedAs({ from: [who("b@example.org")], to: [], cc: null }, OWN)).toBeUndefined();
});
