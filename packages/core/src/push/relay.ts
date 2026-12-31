/**
 * The relay that takes notices to the phones of one published app (docs/specs/L2-push.md §10.3).
 * It is told the name of this phone at Google or Apple, and which server may send to it.
 * Never an address, nor which account is behind.
 */

export interface Registration {
  /** Where a server sends to. Whoever has it can only do it with the key it was made for. */
  readonly endpoint: string;
  /** In milliseconds. */
  readonly expiresAt: number;
  /** What it takes to end it. */
  readonly revokeToken: string;
}

export interface Registrant {
  readonly platform: "fcm" | "apns" | "apns-sandbox";
  readonly app: string;
  readonly token: string;
  readonly vapidKey: string;
  /** 0 to 3: another one for each sign-in, or they write over each other. */
  readonly slot: number;
}

/** `code` is the relay's, or `relay.unreadable` when it did not speak like one. */
export class RelayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`relay: ${String(status)} ${code}`);
    this.name = "RelayError";
  }
}

export class Relay {
  /** `origin`: such as https://relay.example.com. */
  constructor(
    readonly origin: string,
    private readonly fetchImpl: typeof fetch,
  ) {}

  get host(): string {
    return new URL(this.origin).host;
  }

  async register(who: Registrant): Promise<Registration> {
    const response = await this.ask("POST", who);
    if (response.status !== 200) throw await errorOf(response);
    const said = (await response.json().catch(() => undefined)) as Partial<Record<"endpoint" | "expiresAt" | "revokeToken", unknown>> | undefined;
    const { endpoint, revokeToken } = said ?? {};
    const expiresAt = Date.parse(String(said?.expiresAt));
    // Of its own, or the notices of this phone would go somewhere that nobody chose.
    if (typeof endpoint !== "string" || !endpoint.startsWith(`${this.origin}/`) || typeof revokeToken !== "string" || Number.isNaN(expiresAt)) {
      throw new RelayError(200, "relay.unreadable");
    }
    return { endpoint, revokeToken, expiresAt };
  }

  /** True when nothing sent there arrives any more: also when it did not know it, or it had ended. */
  async revoke({ endpoint, revokeToken }: Pick<Registration, "endpoint" | "revokeToken">): Promise<boolean> {
    const { status } = await this.ask("DELETE", { endpoint, revokeToken });
    return status === 204 || status === 404;
  }

  private ask(method: string, body: unknown): Promise<Response> {
    return this.fetchImpl(`${this.origin}/v1/registrations`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
}

async function errorOf(response: Response): Promise<RelayError> {
  const said = (await response.json().catch(() => undefined)) as { readonly code?: unknown } | undefined;
  return new RelayError(response.status, typeof said?.code === "string" ? said.code : "relay.unreadable");
}
