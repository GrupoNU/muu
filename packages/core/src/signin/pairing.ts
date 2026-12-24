/**
 * Adding a phone from the webmail: the webmail's half
 * (docs/specs/L2-device-sessions.md §5.17).
 *
 * The webmail shows a code, the phone reads it and shows a number, and the person
 * types that number here. Only their own phone can show the right one.
 */
import type { DevicesRequest } from "./devices";

export type PairingState = "waiting" | "claimed" | "approved" | "denied" | "expired";

export interface NewPairing {
  readonly id: string;
  /** What the QR code says. It is a secret for as long as it lasts. */
  readonly qr: string;
  /** Seconds. */
  readonly expiresIn: number;
}

export interface Pairing {
  readonly state: PairingState;
  readonly expiresIn: number;
  /** What the app said about itself. Nobody checked it: show it as text. */
  readonly deviceName: string;
  readonly clientName: string;
  /** It answers at the address of Muu's own app, and calls itself so. Any app could. */
  readonly introducesItselfAsMuu: boolean;
  /**
   * Why the right number did not let the phone in. While the state is "claimed" the
   * same number can be sent again.
   */
  readonly problem: string | undefined;
}

/** Why there is no code: a stable code of the server, or "failed". */
export class PairingError extends Error {
  constructor(readonly code: string) {
    super(`pairing: ${code}`);
    this.name = "PairingError";
  }
}

const PATH = "/oauth/pairing";

export class PairingClient {
  constructor(private readonly request: DevicesRequest) {}

  async create(): Promise<NewPairing> {
    const answer = await this.request("POST", PATH, "{}");
    const body = record(await answer.text());
    if (answer.status !== 201) throw new PairingError(text(body.code) || "failed");
    const made = { id: text(body.id), qr: text(body.qr), expiresIn: seconds(body.expiresIn) };
    if (made.id === "" || made.qr === "") throw new PairingError("failed");
    return made;
  }

  /** How it is going. One that is gone is one that expired. */
  async get(id: string): Promise<Pairing> {
    return this.read(await this.request("GET", `${PATH}/${encodeURIComponent(id)}`));
  }

  /** Sends the number that was typed. There is one try: a wrong one ends it. */
  async approve(id: string, number: string): Promise<Pairing> {
    const path = `${PATH}/${encodeURIComponent(id)}/approve`;
    return this.read(await this.request("POST", path, JSON.stringify({ matchCode: number })));
  }

  /** Ends it, so that the code that was on the screen is worth nothing. */
  async cancel(id: string): Promise<void> {
    await this.approve(id, "");
  }

  private async read(answer: Awaited<ReturnType<DevicesRequest>>): Promise<Pairing> {
    if (answer.status !== 200 && answer.status !== 404) throw new PairingError("failed");
    const body = answer.status === 404 ? {} : record(await answer.text());
    const state = STATES.find((s) => s === body.state) ?? "expired";
    return {
      state,
      expiresIn: seconds(body.expiresIn),
      deviceName: text(body.deviceName),
      clientName: text(body.clientName),
      introducesItselfAsMuu: body.asMuu === true,
      problem: text(body.problem) || undefined,
    };
  }
}

const STATES: readonly PairingState[] = ["waiting", "claimed", "approved", "denied", "expired"];

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const seconds = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

function record(json: string): Readonly<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
