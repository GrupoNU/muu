import { DevicesClient } from "@muu/core/signin/devices";

/**
 * "Your devices" as the webmail asks about them: with its own credential, on its
 * own origin, and with no cookie along.
 */
export function webDevicesClient(authorization: string, fetchImpl: typeof fetch = fetch): DevicesClient {
  return new DevicesClient((method, path, body) =>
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
    }),
  );
}
