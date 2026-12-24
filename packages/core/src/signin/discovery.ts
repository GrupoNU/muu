/**
 * From a mail address to the Muu its owner signs in at
 * (docs/specs/L2-device-sessions.md §5.18). For the mobile app: the web one is
 * already at its server.
 *
 * What is at stake is a password: the page this leads to asks for one. So the
 * question is never "does a Muu answer there" — anybody can run one, and it can
 * say "here" about any domain — but "on whose word is THIS host the domain's".
 * There are three:
 *
 *   1. The domain's own web server, over HTTPS (`/.well-known/jmap`, RFC 8620
 *      §2.2). Its certificate proves that the domain said it.
 *   2. The domain's DNS (SRV `_jmap._tcp`). Nothing proves who answered: on the
 *      Wi-Fi of a café it may be the café.
 *   3. Nobody's: `mail.` and `webmail.` are names we try.
 *
 * And what makes a host the domain's is the host's own certificate, for a name
 * at or under the domain. Hence:
 *
 *   - `found`: 1 or 2 named the host, and it is at or under the domain. A forged
 *     DNS answer does not get past the certificate.
 *   - `confirm`: anything else. The person has to say yes to that host.
 *       `delegated`   the domain itself (1) named a host outside it. Customers of
 *                     a provider have this, and a hostile domain would do it too.
 *       `unverified`  a host outside the domain, on nobody's provable word.
 *       `guessed`     a host of the domain that nobody named.
 *
 * What the app owes in return:
 *
 *   - Never open the page by itself. A mistyped domain vouches for itself as well
 *     as the right one does, and no check can tell them apart: `found` still
 *     shows the host and waits for a tap. `confirm` is a question with the host in
 *     it, and "yes" is not its default.
 *   - Show the HOST. The brand is whatever that server says it is: in `confirm`,
 *     leave it out.
 *   - Take a status or a reason it does not know for a "no".
 *
 * HTTPS only: there is no option for anything else, and a server with a bad
 * certificate is one that did not answer. Only the domain leaves the phone; what
 * comes before the @ never does.
 */

/** One SRV record (RFC 2782). */
export interface SrvRecord {
  readonly priority: number;
  readonly weight: number;
  readonly port: number;
  readonly target: string;
}

/** Looks `name` up. An empty list is "there is none"; it rejects when it could not ask. */
export type SrvResolver = (name: string, signal: AbortSignal) => Promise<readonly SrvRecord[]>;

export interface DiscoveryOptions {
  /** Must honour `redirect: "manual"` for a `delegated` answer to be possible (README). */
  readonly fetchImpl?: typeof fetch;
  /** JavaScript has no DNS: without this, SRV is skipped. */
  readonly resolveSrv?: SrvResolver;
  /**
   * Whether the phone reaches the Internet, by the system's own account. Asked
   * only when nothing at all answered, to tell "no Muu" from "no network".
   */
  readonly isOnline?: () => Promise<boolean>;
  /** The person went back. */
  readonly signal?: AbortSignal;
  /** For tests. */
  readonly requestTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
}

/** A Muu that serves the domain. Every URL is on `https://<host>`. */
export interface MuuServer {
  readonly host: string;
  readonly issuer: string;
  readonly jmapSessionUrl: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string;
  /** Where an app says it is leaving. Absent on a server that does not offer it. */
  readonly revocationEndpoint?: string;
}

export type ConfirmReason = "delegated" | "unverified" | "guessed";

export type DiscoveryResult =
  | { readonly status: "found"; readonly domain: string; readonly server: MuuServer }
  | {
      readonly status: "confirm";
      readonly domain: string;
      readonly server: MuuServer;
      readonly reason: ConfirmReason;
    }
  /** There is a Muu at `host` and it does not serve the domain: for its administrator. */
  | { readonly status: "notServed"; readonly domain: string; readonly host: string }
  /** We asked, and there is none: "Tu empresa puede sumarse a Muu". */
  | { readonly status: "none"; readonly domain: string }
  /** We cannot tell. With `host`, that server is the one that is not answering. */
  | { readonly status: "unreachable"; readonly domain: string; readonly host?: string }
  | { readonly status: "invalidAddress" }
  | { readonly status: "cancelled" };

const REQUEST_TIMEOUT_MS = 6_000;
const TOTAL_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const MAX_SRV_TARGETS = 3;
const GUESSES = ["mail", "webmail"];
const WELL_KNOWN = "/.well-known/jmap";
const DISCOVERY = "/oauth/discovery";
const METADATA = "/.well-known/oauth-authorization-server";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME = new RegExp(`^(?:${LABEL}\\.)+${LABEL}$`, "i");

/**
 * A host name as we compare them, or undefined. ASCII only, like the server: an
 * internationalized domain goes in its xn-- form. The last part starts with a
 * letter, as every top-level domain does: a URL takes a name that ends in a
 * number, also `0x1`, for an IP address.
 */
function hostName(raw: string): string | undefined {
  const name = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  // Before lower-casing, which turns some other letters into ASCII ones.
  if (name.length > 253 || !HOST_NAME.test(name) || !/\.[a-z][^.]*$/i.test(name)) return undefined;
  return name.toLowerCase();
}

/** The mail domain of an address, or undefined when it is not one. */
export function mailDomainOf(address: string): string | undefined {
  const text = address.trim();
  const at = text.lastIndexOf("@");
  return at > 0 && !/\s/.test(text) ? hostName(text.slice(at + 1)) : undefined;
}

/** The host and path of a URL we may go to: https, port 443, no credentials. */
function httpsPlace(raw: string, base?: string): { host: string; path: string } | undefined {
  try {
    const url = new URL(raw, base);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
    // `host` carries the port when it is not the default one.
    const host = url.host === url.hostname ? hostName(url.hostname) : undefined;
    return host === undefined ? undefined : { host, path: url.pathname };
  } catch {
    return undefined;
  }
}

/** Runs `work` for at most `ms`, or until `parent` aborts. Undefined when it failed. */
function bounded<T>(
  ms: number,
  parent: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const finish = (value: T | undefined): void => {
      clearTimeout(timer);
      parent.removeEventListener("abort", stop);
      resolve(value);
    };
    // Resolves by itself: not every `fetch` listens to its signal.
    const stop = (): void => {
      controller.abort();
      finish(undefined);
    };
    const timer = setTimeout(stop, ms);
    parent.addEventListener("abort", stop);
    if (parent.aborted) {
      stop();
      return;
    }
    work(controller.signal).then(finish, () => {
      finish(undefined);
    });
  });
}

interface Reply {
  readonly status: number;
  readonly location: string | null;
  /** Where the answer came from, when the runtime followed a redirect we asked it not to. */
  readonly followedTo: string | undefined;
  /** The JSON object of a 200, when one was asked for. */
  readonly json: Readonly<Record<string, unknown>> | undefined;
}

type Read = (host: string, target: string, wantsJson: boolean) => Promise<Reply | undefined>;

function reader(fetchImpl: typeof fetch, ms: number, all: AbortSignal): Read {
  return (host, target, wantsJson) =>
    bounded(ms, all, async (signal) => {
      // Built here from a checked name, never a URL somebody sent.
      const url = `https://${host}${target}`;
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit",
        redirect: "manual",
        signal,
      });
      const body = wantsJson && response.status === 200 ? await response.json().catch(() => undefined) : undefined;
      return {
        status: response.status,
        location: response.headers.get("Location"),
        followedTo: response.url === "" || response.url === url ? undefined : response.url,
        json: typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined,
      };
    });
}

const isRedirect = (status: number): boolean => status >= 300 && status < 400;
const isBusy = (status: number): boolean => status === 429 || status >= 500;

/** A host to try, and on whose word. */
interface Lead {
  readonly host: string;
  readonly word: "domain" | "nobody" | "guess";
}

/** What came of one source. `silent` says nothing, not even that there is a network. */
type Finding =
  | { readonly kind: "server"; readonly server: MuuServer; readonly reason: ConfirmReason | undefined }
  | { readonly kind: "notServed" | "down"; readonly host: string }
  | { readonly kind: "absent" | "silent" };

/** What a host says about the domain. */
type Word =
  | { readonly kind: "here" | "unknown" | "busy" | "notMuu" | "silent" }
  | { readonly kind: "elsewhere"; readonly host: string };

class Search {
  private readonly asked = new Map<string, Promise<Word>>();

  constructor(
    private readonly domain: string,
    private readonly read: Read,
  ) {}

  /** Source 1. Every step has to be one we would have taken ourselves. */
  async wellKnown(): Promise<Finding> {
    let host = this.domain;
    for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
      const reply = await this.read(host, WELL_KNOWN, false);
      if (reply === undefined || (isBusy(reply.status) && host !== this.domain)) {
        // The domain sent us to `host`; before that, there may be no web server.
        return host === this.domain ? { kind: "silent" } : { kind: "down", host };
      }
      if (reply.followedTo !== undefined) {
        // The steps in between were taken without us, and one over plain HTTP is
        // anybody's: this is not the domain's word any more.
        const end = httpsPlace(reply.followedTo);
        if (end?.path !== WELL_KNOWN || !isSession(reply.status)) return { kind: "absent" };
        return this.follow({ host: end.host, word: "nobody" });
      }
      if (!isRedirect(reply.status)) {
        return isSession(reply.status) ? this.follow({ host, word: "domain" }) : { kind: "absent" };
      }
      const next = httpsPlace(reply.location ?? "", `https://${host}${WELL_KNOWN}`);
      // To another path it is a site that sends everything to its front page.
      if (next?.path !== WELL_KNOWN) return { kind: "absent" };
      host = next.host;
    }
    return { kind: "absent" };
  }

  /** Source 2: the first target, in the order the records ask for, that comes to something. */
  async srv(records: readonly SrvRecord[] | undefined): Promise<Finding> {
    const targets = [...(records ?? [])]
      .sort(
        (a, b) =>
          a.priority - b.priority || b.weight - a.weight || (a.target.toLowerCase() < b.target.toLowerCase() ? -1 : 1),
      )
      // An issuer is on 443. A target "." means "not offered", and is no name.
      .flatMap((r) => (r.port === 443 ? (hostName(r.target) ?? []) : []));
    const hosts = [...new Set(targets)].slice(0, MAX_SRV_TARGETS);
    return firstOf(hosts.map((host) => this.follow({ host, word: "nobody" })));
  }

  /** Source 3. */
  guess(label: string): Promise<Finding> {
    return this.follow({ host: `${label}.${this.domain}`, word: "guess" });
  }

  /** Asks a host, and the one it points to, if it does; no further. */
  private async follow(lead: Lead): Promise<Finding> {
    const first = await this.ask(lead.host);
    if (first.kind !== "elsewhere") return this.conclude(lead, lead.host, first);
    const second = await this.ask(first.host);
    // A Muu that points at one that does not know: theirs to fix.
    if (second.kind !== "here" && second.kind !== "busy" && second.kind !== "silent") {
      return { kind: "notServed", host: lead.host };
    }
    // Whoever named the first host did not name this one.
    const word = lead.word === "domain" ? "nobody" : lead.word;
    return this.conclude({ host: lead.host, word }, first.host, second.kind === "silent" ? { kind: "busy" } : second);
  }

  private async conclude(lead: Lead, host: string, word: Word): Promise<Finding> {
    switch (word.kind) {
      case "here": {
        const server = await this.server(host);
        return server === undefined ? { kind: "down", host } : { kind: "server", server, reason: this.doubt(lead, host) };
      }
      case "busy":
        return { kind: "down", host };
      case "silent":
        // A guess that does not exist looks like this too.
        return lead.word === "guess" ? { kind: "silent" } : { kind: "down", host };
      case "notMuu":
        return { kind: "absent" };
      default:
        return { kind: "notServed", host };
    }
  }

  /** Why the person has to confirm `host`, or undefined when it is proven. */
  private doubt(lead: Lead, host: string): ConfirmReason | undefined {
    if (host === this.domain || host.endsWith(`.${this.domain}`)) {
      return lead.word === "guess" ? "guessed" : undefined;
    }
    return lead.word === "domain" ? "delegated" : "unverified";
  }

  /** Several sources tend to lead to the same host: it is asked once. */
  private ask(host: string): Promise<Word> {
    const before = this.asked.get(host);
    if (before !== undefined) return before;
    const word = this.askOnce(host);
    this.asked.set(host, word);
    return word;
  }

  private async askOnce(host: string): Promise<Word> {
    const reply = await this.read(host, `${DISCOVERY}?domain=${this.domain}`, true);
    if (reply === undefined) return { kind: "silent" };
    if (isBusy(reply.status)) return { kind: "busy" };
    const said = reply.json;
    if (reply.followedTo !== undefined || said?.domain !== this.domain) {
      return { kind: "notMuu" };
    }
    const issuer = `https://${host}`;
    switch (said.status) {
      case "here":
        // It speaks for itself and for nobody else.
        return said.issuer === issuer && said.jmapSessionUrl === issuer + WELL_KNOWN
          ? { kind: "here" }
          : { kind: "notMuu" };
      case "elsewhere": {
        const origin = said.origin;
        const other = typeof origin === "string" ? httpsPlace(origin)?.host : undefined;
        return other === undefined || other === host ? { kind: "unknown" } : { kind: "elsewhere", host: other };
      }
      default:
        // `unknown`, and whatever a newer server says that this app does not know.
        return typeof said.status === "string" ? { kind: "unknown" } : { kind: "notMuu" };
    }
  }

  /** The metadata (RFC 8414 §3.3): its issuer is where we got it, and so is the rest. */
  private async server(host: string): Promise<MuuServer | undefined> {
    const reply = await this.read(host, METADATA, true);
    const said = reply?.followedTo === undefined ? reply?.json : undefined;
    const issuer = `https://${host}`;
    if (said?.issuer !== issuer) return undefined;
    const endpoint = (name: string): string | undefined => {
      const value = said[name];
      return typeof value === "string" && value.startsWith(`${issuer}/`) ? value : undefined;
    };
    const authorizationEndpoint = endpoint("authorization_endpoint");
    const tokenEndpoint = endpoint("token_endpoint");
    const registrationEndpoint = endpoint("registration_endpoint");
    const revocationEndpoint = endpoint("revocation_endpoint");
    if (authorizationEndpoint === undefined || tokenEndpoint === undefined || registrationEndpoint === undefined) {
      return undefined;
    }
    return {
      host,
      issuer,
      jmapSessionUrl: issuer + WELL_KNOWN,
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint,
      ...(revocationEndpoint === undefined ? {} : { revocationEndpoint }),
    };
  }
}

/** Muu answers it by asking for credentials; other servers may just answer. */
const isSession = (status: number): boolean => status === 200 || status === 401;

const RANK = { silent: 0, absent: 1, down: 2, notServed: 2, server: 4 };

/**
 * An `unverified` host comes after every other that serves the domain, guesses
 * included: whoever forges DNS answers must not be able to put a stranger's host
 * in front of one of the domain's own.
 */
const rankOf = (f: Finding): number => (f.kind === "server" && f.reason === "unverified" ? 3 : RANK[f.kind]);

/**
 * The best of several findings that are already under way; of two as good, the
 * first of the list. Never the first to arrive: the same answers give the same
 * result on a fast network and on a slow one.
 */
async function firstOf(findings: readonly Promise<Finding>[]): Promise<Finding> {
  let best: Finding = { kind: "silent" };
  for (const pending of findings) {
    const finding = await pending;
    if (rankOf(finding) > rankOf(best)) best = finding;
    if (rankOf(best) === RANK.server) break;
  }
  return best;
}

/** Finds the Muu of a mail address. Never rejects. */
export async function discoverMuu(address: string, options: DiscoveryOptions = {}): Promise<DiscoveryResult> {
  const domain = mailDomainOf(address);
  if (domain === undefined) return { status: "invalidAddress" };

  const cancelled = (): boolean => options.signal?.aborted === true;
  const all = new AbortController();
  const stop = (): void => {
    all.abort();
  };
  const timer = setTimeout(stop, options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS);
  options.signal?.addEventListener("abort", stop);
  if (cancelled()) stop();

  const ms = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const { resolveSrv, isOnline } = options;
  try {
    const search = new Search(
      domain,
      reader(options.fetchImpl ?? ((url, init) => fetch(url, init)), ms, all.signal),
    );
    const records =
      resolveSrv === undefined
        ? Promise.resolve(undefined)
        : bounded(ms, all.signal, (signal) => resolveSrv(`_jmap._tcp.${domain}`, signal));
    // All at once; what each is worth is its place in the list.
    const finding = await firstOf([
      search.wellKnown(),
      records.then((found) => search.srv(found)),
      ...GUESSES.map((label) => search.guess(label)),
    ]);
    if (cancelled()) return { status: "cancelled" };
    switch (finding.kind) {
      case "server":
        return finding.reason === undefined
          ? { status: "found", domain, server: finding.server }
          : { status: "confirm", domain, server: finding.server, reason: finding.reason };
      case "notServed":
        return { status: "notServed", domain, host: finding.host };
      case "down":
        return { status: "unreachable", domain, host: finding.host };
      case "absent":
        return { status: "none", domain };
      case "silent":
        break;
    }
    const online =
      isOnline !== undefined && (await bounded(ms, new AbortController().signal, () => isOnline())) === true;
    if (cancelled()) return { status: "cancelled" };
    return online ? { status: "none", domain } : { status: "unreachable", domain };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    // Whatever is still being asked no longer matters.
    stop();
  }
}
