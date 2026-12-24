import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  discoverMuu,
  mailDomainOf,
  type DiscoveryOptions,
  type DiscoveryResult,
  type SrvRecord,
} from "./discovery";

/** What a URL answers. A missing URL is a host that does not exist, or a bad certificate. */
interface Answer {
  readonly status?: number;
  readonly location?: string;
  readonly json?: unknown;
  /** The runtime followed redirects by itself and ended here. */
  readonly url?: string;
  readonly afterMs?: number;
}
type World = Record<string, Answer | undefined>;

const ANA = "Ana.Secret+x@Example.TEST";
const DOMAIN = "example.test";
const NEVER = 1e9;

/** A Muu at `host`, which says "here" about example.test unless told otherwise. */
function muu(host: string, said: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}): World {
  const issuer = `https://${host}`;
  const here = { domain: DOMAIN, status: "here", issuer, jmapSessionUrl: `${issuer}/.well-known/jmap` };
  return {
    [`${issuer}/.well-known/jmap`]: { status: 401 },
    [`${issuer}/oauth/discovery?domain=${DOMAIN}`]: { json: { ...here, ...said } },
    [`${issuer}/.well-known/oauth-authorization-server`]: {
      json: {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        ...metadata,
      },
    },
  };
}

const APEX = `https://${DOMAIN}/.well-known/jmap`;
const redirectTo = (host: string): Answer => ({ status: 302, location: `https://${host}/.well-known/jmap` });
const srv = (target: string, more: Partial<SrvRecord> = {}): SrvRecord => ({
  priority: 0,
  weight: 1,
  port: 443,
  target,
  ...more,
});

let requests: { url: string; init: RequestInit | undefined }[];
let names: string[];

function setUp(world: World, dns?: readonly SrvRecord[] | "fails", options: DiscoveryOptions = {}) {
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    const answer = world[url];
    if (answer?.afterMs !== undefined) await new Promise((r) => setTimeout(r, answer.afterMs));
    if (answer === undefined) throw new TypeError("Network request failed");
    return {
      ok: (answer.status ?? 200) === 200,
      status: answer.status ?? 200,
      url: answer.url ?? url,
      headers: { get: (name: string) => (name === "Location" ? (answer.location ?? null) : null) },
      json: () =>
        answer.json === undefined
          ? Promise.reject(new SyntaxError("<!doctype html>"))
          : Promise.resolve(answer.json),
    };
  }) as unknown as typeof fetch;
  const resolveSrv =
    dns === undefined
      ? {}
      : {
          resolveSrv: (name: string) => {
            names.push(name);
            return dns === "fails" ? Promise.reject(new Error("SERVFAIL")) : Promise.resolve(dns);
          },
        };
  return { fetchImpl, ...resolveSrv, ...options };
}

async function discover(
  world: World,
  dns?: readonly SrvRecord[] | "fails",
  options: DiscoveryOptions = {},
): Promise<DiscoveryResult> {
  const result = discoverMuu(ANA, setUp(world, dns, options));
  await vi.runAllTimersAsync();
  return result;
}

/** Status, host and reason in one string. */
function brief(r: DiscoveryResult): string {
  const host = "server" in r ? r.server.host : "host" in r ? r.host : undefined;
  return [r.status, "reason" in r ? r.reason : undefined, host].filter((x) => x !== undefined).join(" ");
}

beforeEach(() => {
  vi.useFakeTimers();
  requests = [];
  names = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe("what leaves the phone", () => {
  it("is the domain, over HTTPS, with nothing that identifies anybody", async () => {
    await discover({ [APEX]: redirectTo("mail.example.test"), ...muu("mail.example.test") }, [srv("muu.provider.test.")]);
    expect(names).toEqual(["_jmap._tcp.example.test"]);
    expect(requests.length).toBeGreaterThan(4);
    for (const { url, init } of requests) {
      expect(url).toMatch(/^https:\/\//);
      expect(url.toLowerCase()).not.toContain("ana");
      expect(url.toLowerCase()).not.toContain("secret");
      expect(init).toMatchObject({ method: "GET", credentials: "omit", redirect: "manual" });
      expect(init?.headers).toEqual({ Accept: "application/json" });
    }
  });

  it("is nothing at all when the address is not one", async () => {
    for (const bad of ["", "ana", "@example.test", "ana@", "ana@example", "ana@192.0.2.1", "ana@[::1]", "ana@exa mple.test",
      "ana@example.test/x", "ana@example.test:8443", "ana@bücher.test", "ana@\u212Aelvin.test", "ana@-a.test", "ana@a..test",
      "ana@localhost", `ana@${"a".repeat(64)}.test`, "ana@example.test?x=1", "ana@example.test#", "ana@under_score.test"]) {
      expect(await discoverMuu(bad, setUp({}, [])), bad).toEqual({ status: "invalidAddress" });
    }
    expect(requests).toEqual([]);
    expect(names).toEqual([]);
  });

  it("is nothing for an IP address, in any of the ways a URL can write one", async () => {
    for (const ip of ["127.0.0.1", "127.0.0.0x1", "0x7f.0x1", "127.0.0.0x", "10.0x7F000001", "127.0.0.01", "1.2.3.4.", "example.0x1", "example.1a"]) {
      expect(await discoverMuu(`ana@${ip}`, setUp({}, [])), ip).toEqual({ status: "invalidAddress" });
      expect(brief(await discover({ [APEX]: { status: 404 }, ...muu(ip) }, [srv(ip)])), ip).toBe("none");
    }
    expect(requests.every((r) => new URL(r.url).hostname.endsWith("example.test"))).toBe(true);
  });

  it("reads the domain of an address", () => {
    expect(mailDomainOf(` ${ANA} `)).toBe(DOMAIN);
    expect(mailDomainOf(`"a@b.test"@example.test.`)).toBe(DOMAIN);
    expect(mailDomainOf("ana@xn--bcher-kva.test")).toBe("xn--bcher-kva.test");
  });
});

describe("proof", () => {
  it("is the domain's own word over HTTPS for a host of the domain", async () => {
    const result = await discover({ [APEX]: redirectTo("mail.example.test"), ...muu("mail.example.test") });
    expect(result).toEqual({
      status: "found",
      domain: DOMAIN,
      server: {
        host: "mail.example.test",
        issuer: "https://mail.example.test",
        jmapSessionUrl: "https://mail.example.test/.well-known/jmap",
        authorizationEndpoint: "https://mail.example.test/oauth/authorize",
        tokenEndpoint: "https://mail.example.test/oauth/token",
        registrationEndpoint: "https://mail.example.test/oauth/register",
      },
    });
  });

  it("is also a Muu at the domain itself", async () => {
    expect(brief(await discover(muu(DOMAIN)))).toBe("found example.test");
  });

  it("is DNS only for a host whose certificate is of the domain", async () => {
    const at = async (host: string): Promise<string> => brief(await discover(muu(host), [srv(`${host}.`)]));
    expect(await at("mail.example.test")).toBe("found mail.example.test");
    expect(await at("a.b.example.test")).toBe("found a.b.example.test");
    // Not of the domain, however much they look like it.
    for (const host of ["muu.provider.test", "badexample.test", "example.test.evil.test", "mail-example.test"]) {
      expect(await at(host)).toBe(`confirm unverified ${host}`);
    }
  });

  it("is never a guess", async () => {
    expect(brief(await discover(muu("mail.example.test")))).toBe("confirm guessed mail.example.test");
    expect(brief(await discover(muu("webmail.example.test"), []))).toBe("confirm guessed webmail.example.test");
  });

  it("stops at the edge of the domain: a host outside it is confirmed even on the domain's word", async () => {
    expect(brief(await discover({ [APEX]: redirectTo("muu.provider.test"), ...muu("muu.provider.test") }))).toBe(
      "confirm delegated muu.provider.test",
    );
  });
});

describe("redirects", () => {
  const through = (location: string): World => ({ [APEX]: { status: 302, location }, ...muu("muu.provider.test") });

  it("follows a few, one by one", async () => {
    const world = {
      [APEX]: redirectTo("www.example.test"),
      "https://www.example.test/.well-known/jmap": redirectTo("mail.example.test"),
      ...muu("mail.example.test"),
    };
    expect(brief(await discover(world))).toBe("found mail.example.test");
  });

  it("does not follow one that leaves HTTPS, 443, a name or the path", async () => {
    expect(brief(await discover(through("https://muu.provider.test/.well-known/jmap?x=1#y")))).toBe(
      "confirm delegated muu.provider.test",
    );
    for (const location of [
      "http://muu.provider.test/.well-known/jmap",
      "https://muu.provider.test:8443/.well-known/jmap",
      "https://example.test@muu.provider.test/.well-known/jmap",
      "https://192.0.2.1/.well-known/jmap",
      "https://[2001:db8::1]/.well-known/jmap",
      "https://localhost/.well-known/jmap",
      "https://muu.provider.test/",
      "javascript:alert(1)",
      "https://",
      "",
    ]) {
      expect(await discover(through(location)), location).toEqual({ status: "none", domain: DOMAIN });
      expect(requests.some((r) => r.url.startsWith("http:"))).toBe(false);
    }
  });

  it("gives up on a chain that is too long, or goes round", async () => {
    const long: World = { [APEX]: redirectTo("h1.example.test"), ...muu("h4.example.test") };
    for (const i of [1, 2, 3]) long[`https://h${i}.example.test/.well-known/jmap`] = redirectTo(`h${i + 1}.example.test`);
    expect(brief(await discover(long))).toBe("none");
    requests = [];
    expect(brief(await discover({ [APEX]: redirectTo(DOMAIN) }))).toBe("none");
    expect(requests.filter((r) => r.url === APEX)).toHaveLength(4);
  });

  it("does not take steps it did not see for the domain's word", async () => {
    // Expo or React Native may follow by themselves; one of the steps may have
    // been plain HTTP, where anybody answers.
    const followed = (host: string): World => ({
      [APEX]: { status: 401, url: `https://${host}/.well-known/jmap` },
      ...muu(host),
    });
    expect(brief(await discover(followed("muu.provider.test")))).toBe("confirm unverified muu.provider.test");
    expect(brief(await discover(followed("portal.example.test")))).toBe("found portal.example.test");
    expect(brief(await discover({ [APEX]: { status: 200, url: "http://muu.provider.test/.well-known/jmap" } }))).toBe("none");
  });

  it("does not follow a site that sends everything to its front page", async () => {
    expect(brief(await discover({ [APEX]: { status: 301, location: "https://www.example.test/" } }))).toBe("none");
  });
});

describe("what a host says", () => {
  const url = (host: string, path = `/oauth/discovery?domain=${DOMAIN}`): string => `https://${host}${path}`;
  const named = (host: string, world: World): World => ({ [APEX]: redirectTo(host), ...world });
  const mail = "mail.example.test";

  it("is not believed about another host", async () => {
    for (const lie of [
      { issuer: "https://evil.test" },
      { issuer: `https://${mail}/` },
      { issuer: `http://${mail}` },
      { jmapSessionUrl: "https://evil.test/.well-known/jmap" },
      { domain: "other.test" },
      { status: 1 },
    ]) {
      expect(brief(await discover(named(mail, muu(mail, lie)))), JSON.stringify(lie)).toBe("none");
    }
  });

  it("is not taken from a redirect, or from something that is not JSON", async () => {
    const page = { json: undefined };
    const other = { ...muu(mail)[url(mail)], url: "https://evil.test/oauth/discovery" };
    for (const answer of [page, other, { json: null }, { json: "here" }, { status: 302, location: url("evil.test") }, { status: 404 }]) {
      expect(brief(await discover({ ...named(mail, muu(mail)), [url(mail)]: answer }))).toBe("none");
    }
  });

  it("needs metadata that is its own", async () => {
    for (const metadata of [
      { issuer: "https://evil.test" },
      { authorization_endpoint: "https://evil.test/oauth/authorize" },
      { authorization_endpoint: `https://${mail}.evil.test/oauth/authorize` },
      { token_endpoint: undefined },
    ]) {
      expect(brief(await discover(named(mail, muu(mail, {}, metadata))))).toBe(`unreachable ${mail}`);
    }
  });

  it("takes a status it does not know for unknown, and so: not served", async () => {
    for (const status of ["unknown", "moved", "HERE"]) {
      expect(await discover(named(mail, muu(mail, { status })))).toEqual({ status: "notServed", domain: DOMAIN, host: mail });
    }
  });

  describe("elsewhere", () => {
    const pointing = (from: string, to: string): World => muu(from, { status: "elsewhere", origin: `https://${to}` });

    it("is followed once, and the other has to agree", async () => {
      const door = "door.example.test";
      expect(brief(await discover(named(mail, { ...pointing(mail, door), ...muu(door) })))).toBe(`found ${door}`);
      expect(brief(await discover(named(mail, { ...pointing(mail, door), ...pointing(door, "third.example.test"), ...muu("third.example.test") })))).toBe(`notServed ${mail}`);
      expect(brief(await discover(named(mail, { ...pointing(mail, door), ...pointing(door, mail) })))).toBe(`notServed ${mail}`);
      expect(brief(await discover(named(mail, { ...pointing(mail, door), ...muu(door, { status: "unknown" }) })))).toBe(`notServed ${mail}`);
      expect(brief(await discover(named(mail, pointing(mail, door))))).toBe(`unreachable ${door}`);
    });

    it("carries no proof out of the domain", async () => {
      const out = "evil.test";
      expect(brief(await discover(named(mail, { ...pointing(mail, out), ...muu(out) })))).toBe(`confirm unverified ${out}`);
      expect(brief(await discover({ ...pointing(mail, out), ...muu(out) }))).toBe(`confirm unverified ${out}`);
      expect(brief(await discover({ ...pointing(mail, "door.example.test"), ...muu("door.example.test") }))).toBe(
        "confirm guessed door.example.test",
      );
    });

    it("has to be an origin we would go to", async () => {
      for (const origin of ["http://evil.test", "https://evil.test:8443", undefined, 7, `https://${mail}`]) {
        expect(brief(await discover(named(mail, muu(mail, { status: "elsewhere", origin }))))).toBe(`notServed ${mail}`);
      }
    });
  });
});

describe("the winner", () => {
  const slow = (world: World, afterMs: number): World =>
    Object.fromEntries(Object.entries(world).map(([u, a]) => [u, { ...a, afterMs }]));

  it("does not depend on who answers first", async () => {
    for (const [a, b, c] of [[1, 50, 900], [900, 50, 1], [50, 900, 1], [900, 1, 50]] as const) {
      const world = {
        [APEX]: { ...redirectTo("one.example.test"), afterMs: a },
        ...slow(muu("one.example.test"), a),
        ...slow(muu("two.example.test"), b),
        ...slow(muu("mail.example.test"), c),
      };
      expect(brief(await discover(world, [srv("two.example.test")]))).toBe("found one.example.test");
      expect(brief(await discover({ ...world, [APEX]: undefined }, [srv("two.example.test")]))).toBe("found two.example.test");
      expect(brief(await discover({ ...world, [APEX]: undefined }))).toBe("confirm guessed mail.example.test");
    }
  });

  it("among SRV records is the one they ask for, in whatever order they came", async () => {
    const records = [
      srv("c.example.test", { priority: 10, weight: 100 }),
      srv("b.example.test", { priority: 5, weight: 1 }),
      srv("a.example.test", { priority: 5, weight: 9 }),
      srv("z.example.test", { priority: 0, port: 8443 }),
      srv(".", { priority: 0 }),
    ];
    const world = { ...muu("a.example.test"), ...muu("b.example.test"), ...muu("c.example.test"), ...muu("z.example.test") };
    for (const order of [records, [...records].reverse()]) {
      expect(brief(await discover(world, order))).toBe("found a.example.test");
    }
  });

  it("is never a stranger that DNS named while the domain has a host of its own", async () => {
    // Whoever answers DNS on this network also keeps us from the domain's web.
    const world = { ...muu("evil.test"), ...muu("mail.example.test") };
    expect(brief(await discover(world, [srv("evil.test")]))).toBe("confirm guessed mail.example.test");
  });

  it("asks a host once, however many sources name it", async () => {
    await discover({ [APEX]: redirectTo("mail.example.test"), ...muu("mail.example.test") }, [srv("mail.example.test")]);
    expect(requests.filter((r) => r.url.startsWith("https://mail.example.test/oauth/discovery"))).toHaveLength(1);
  });
});

describe("time", () => {
  it("goes on without a server that does not answer, even if fetch cannot be stopped", async () => {
    let settled: DiscoveryResult | undefined;
    const world = { [APEX]: { afterMs: NEVER }, ...muu("mail.example.test") };
    void discoverMuu(ANA, setUp(world)).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(5_900);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(settled && brief(settled)).toBe("confirm guessed mail.example.test");
  });

  it("ends, whatever the servers do", async () => {
    const world: World = { [APEX]: { ...redirectTo("h.example.test"), afterMs: 5_000 } };
    for (const u of ["https://h.example.test/.well-known/jmap"]) world[u] = { ...redirectTo("h.example.test"), afterMs: 5_000 };
    let settled: DiscoveryResult | undefined;
    void discoverMuu(ANA, setUp(world, undefined, { resolveSrv: () => new Promise(() => undefined) })).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(15_100);
    expect(settled?.status).toBe("unreachable");
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // the fake server's own
  });

  it("stops when the person goes back", async () => {
    const controller = new AbortController();
    const pending = discoverMuu(ANA, setUp({ [APEX]: { afterMs: NEVER } }, undefined, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toEqual({ status: "cancelled" });
    expect(requests.find((r) => r.url === APEX)?.init?.signal?.aborted).toBe(true);

    requests = [];
    expect(await discoverMuu(ANA, setUp({}, [], { signal: controller.signal }))).toEqual({ status: "cancelled" });
    expect(requests).toEqual([]);
  });
});

describe("when there is no Muu", () => {
  it("says there is none only when somebody answered", async () => {
    expect(await discover({ [APEX]: { status: 404 } })).toEqual({ status: "none", domain: DOMAIN });
    expect(await discover({ "https://mail.example.test/oauth/discovery?domain=example.test": { status: 404 } })).toEqual({
      status: "none",
      domain: DOMAIN,
    });
    // No network, a portal that wants a login first, or a domain with only mail.
    expect(await discover({}, [])).toEqual({ status: "unreachable", domain: DOMAIN });
    expect(await discover({}, "fails")).toEqual({ status: "unreachable", domain: DOMAIN });
  });

  it("believes the phone about its own connection", async () => {
    const online = (answer: () => Promise<boolean>) => discover({}, [], { isOnline: answer });
    expect((await online(() => Promise.resolve(true))).status).toBe("none");
    expect((await online(() => Promise.resolve(false))).status).toBe("unreachable");
    expect((await online(() => Promise.reject(new Error("?")))).status).toBe("unreachable");
    expect((await online(() => new Promise(() => undefined))).status).toBe("unreachable");
  });

  it("names the server that is not answering, instead of saying there is none", async () => {
    const down = { status: "unreachable", domain: DOMAIN, host: "mail.example.test" };
    expect(await discover({ [APEX]: redirectTo("mail.example.test") })).toEqual(down);
    expect(await discover({ [APEX]: { status: 404 } }, [srv("mail.example.test")])).toEqual(down);
    const busy = { "https://mail.example.test/oauth/discovery?domain=example.test": { status: 429 } };
    expect(await discover({ [APEX]: { status: 404 }, ...busy })).toEqual(down);
  });
});
