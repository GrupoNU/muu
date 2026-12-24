import { DevicesClient, type DevicesRequest } from "@muu/core/signin/devices";
import { PairingClient } from "@muu/core/signin/pairing";

/** What "Your devices" needs. */
export interface WebDevices {
  readonly devices: DevicesClient;
  readonly pairing: PairingClient;
}

/**
 * "Your devices" as the webmail asks about them: with its own credential, on its
 * own origin, and with no cookie along.
 */
export function webDevices(authorization: string, fetchImpl: typeof fetch = fetch): WebDevices {
  const request: DevicesRequest = (method, path, body) =>
    fetchImpl(path, {
      method,
      headers: {
        Authorization: authorization,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
      cache: "no-store",
      credentials: "omit",
    });
  return { devices: new DevicesClient(request), pairing: new PairingClient(request) };
}
