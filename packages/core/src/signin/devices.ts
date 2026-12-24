/**
 * "Your devices": the phones a mailbox is signed in on
 * (docs/specs/L2-device-sessions.md §5.15).
 *
 * The caller brings the request function, because each client authenticates in its
 * own way: the webmail with its credential, the app with a signed proof.
 */

export type DeviceState = "active" | "revoked" | "expired" | "unknown";

export interface DeviceSession {
  readonly id: string;
  /** The device this request came from. Never in the webmail, which is not one. */
  readonly current: boolean;
  readonly state: DeviceState;
  /** What the app said about itself. Nobody checked it: show it as text. */
  readonly clientName: string;
  readonly deviceName: string;
  readonly platform: string;
  readonly createdAt: string;
  /** Why and when it ended. */
  readonly reason: string;
  readonly revokedAt: string | undefined;
  /** Undefined for one that was never used. */
  readonly lastSeenAt: string | undefined;
  /** It was told, or will be, to erase the mail it keeps. */
  readonly wipe: boolean;
  /** When it was told so, which is not proof that it did it. */
  readonly wipeSignaledAt: string | undefined;
}

export interface Devices {
  readonly sessions: readonly DeviceSession[];
  /** This sign-in sees the others and may close them. */
  readonly canManage: boolean;
  /** It may also have them erase their mail. */
  readonly canWipe: boolean;
  /** It may add a phone with a QR code. */
  readonly canPair: boolean;
}

/** What became of closing one, or all the others. */
export interface DevicesClosed {
  /** How many, when all the others were closed. */
  readonly revoked: number | undefined;
  /** They will erase their mail. Never more than what was asked for. */
  readonly wipe: boolean;
}

/** `path` is on the server of the mailbox; `body` is JSON or nothing. */
export type DevicesRequest = (
  method: "GET" | "POST",
  path: string,
  body?: string,
) => Promise<{ readonly status: number; text(): Promise<string> }>;

/** The server answered something this cannot go on with. */
export class DevicesError extends Error {
  constructor(readonly status: number) {
    super(`devices: the server answered ${String(status)}`);
    this.name = "DevicesError";
  }
}

const PATH = "/oauth/sessions";

export class DevicesClient {
  constructor(private readonly request: DevicesRequest) {}

  /** The list, or undefined where no app signs in: there is nothing to show. */
  async list(): Promise<Devices | undefined> {
    const answer = await this.request("GET", PATH);
    if (answer.status === 404) return undefined;
    if (answer.status !== 200) throw new DevicesError(answer.status);
    return parseDevices(await answer.text());
  }

  /**
   * Closes one. Closing one that is closed already is no error, and it is how a
   * device that lost its session is told to erase its mail.
   */
  async close(id: string, wipe: boolean): Promise<DevicesClosed> {
    const answer = await this.request(
      "POST",
      `${PATH}/${encodeURIComponent(id)}/revoke`,
      JSON.stringify({ wipe }),
    );
    // No body is "exactly as asked".
    if (answer.status === 204) return { revoked: undefined, wipe };
    // Gone, which is what was wanted; nothing of it is left to erase it by.
    if (answer.status === 404) return { revoked: undefined, wipe: false };
    if (answer.status !== 200) throw new DevicesError(answer.status);
    return { revoked: undefined, wipe: wipe && record(await answer.text()).wipe === true };
  }

  /** Closes every device but the one that asks. */
  async closeOthers(wipe: boolean): Promise<DevicesClosed> {
    const answer = await this.request("POST", `${PATH}/revoke-others`, JSON.stringify({ wipe }));
    if (answer.status !== 200) throw new DevicesError(answer.status);
    const body = record(await answer.text());
    return {
      revoked: typeof body.revoked === "number" ? body.revoked : undefined,
      wipe: wipe && body.wipe === true,
    };
  }
}

/** Reads the list. Whatever is not what it should be is left out, never guessed. */
export function parseDevices(json: string): Devices {
  const body = record(json);
  const sessions = Array.isArray(body.sessions) ? body.sessions : [];
  return {
    sessions: sessions.flatMap((item: unknown): DeviceSession[] => {
      const s = asRecord(item);
      const id = text(s.id);
      if (id === "") return [];
      return [
        {
          id,
          current: s.current === true,
          state:
            s.state === "active" || s.state === "revoked" || s.state === "expired"
              ? s.state
              : "unknown",
          clientName: text(s.clientName),
          deviceName: text(s.deviceName),
          platform: text(s.platform),
          createdAt: text(s.createdAt),
          reason: text(s.reason),
          revokedAt: text(s.revokedAt) || undefined,
          lastSeenAt: text(s.lastSeenAt) || undefined,
          wipe: s.wipe === true,
          wipeSignaledAt: text(s.wipeSignaledAt) || undefined,
        },
      ];
    }),
    canManage: body.canManage === true,
    canWipe: body.canWipe === true,
    canPair: body.canPair === true,
  };
}

/**
 * The closed devices worth showing: those asked to erase their mail, while it
 * matters whether they have heard of it.
 */
export function wipedDevices(devices: Devices): readonly DeviceSession[] {
  return devices.sessions.filter((s) => s.state === "revoked" && s.wipe);
}

/**
 * The closed devices that may still keep mail: nobody has told them to erase it, and
 * they did not sign out by themselves, which erases it. After a theft this is where
 * the phone is, because changing the password closed it.
 */
export function closedDevices(devices: Devices): readonly DeviceSession[] {
  return devices.sessions.filter(
    (s) => (s.state === "revoked" || s.state === "expired") && !s.wipe && s.reason !== "user_signed_out",
  );
}

/** The ones that are open: the one that asks first. */
export function openDevices(devices: Devices): readonly DeviceSession[] {
  const open = devices.sessions.filter((s) => s.state === "active");
  return [...open.filter((s) => s.current), ...open.filter((s) => !s.current)];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function record(json: string): Readonly<Record<string, unknown>> {
  try {
    return asRecord(JSON.parse(json));
  } catch {
    return {};
  }
}
