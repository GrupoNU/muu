import { useCallback, useEffect, useRef, useState } from "react";

import type { Devices, DevicesClient, DevicesClosed } from "@muu/core/signin/devices";

/**
 * The person's devices, read when the row is on screen.
 *
 * "absent" is that there is nothing to show here: a session that is not the
 * owner's, or a server where no app signs in.
 */
export interface DevicesState {
  readonly state: "absent" | "loading" | "failed" | "ready";
  readonly devices: Devices | undefined;
  readonly reload: () => void;
  /** Closes one, or every one without an id. Undefined when it could not. */
  readonly close: (id: string | undefined, wipe: boolean) => Promise<DevicesClosed | undefined>;
}

export function useDevices(client: DevicesClient | undefined): DevicesState {
  const [state, setState] = useState<DevicesState["state"]>(client === undefined ? "absent" : "loading");
  const [devices, setDevices] = useState<Devices | undefined>(undefined);
  // The newest question is the one whose answer counts.
  const asked = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    asked.current += 1;
    const mine = asked.current;
    if (client === undefined) {
      setState("absent");
      return;
    }
    let next: Devices | undefined;
    let failed = false;
    try {
      next = await client.list();
    } catch {
      failed = true;
    }
    if (mine !== asked.current) return;
    if (failed) {
      setState("failed");
      return;
    }
    setDevices(next);
    setState(next === undefined ? "absent" : "ready");
  }, [client]);

  useEffect(() => {
    setDevices(undefined);
    void load();
    return () => {
      asked.current += 1;
    };
  }, [load]);

  const reload = useCallback(() => {
    setState("loading");
    void load();
  }, [load]);

  const close = useCallback<DevicesState["close"]>(
    async (id, wipe) => {
      if (client === undefined) return undefined;
      try {
        return await (id === undefined ? client.closeOthers(wipe) : client.close(id, wipe));
      } catch {
        return undefined;
      } finally {
        // Also after a failure: it may have been closed all the same.
        await load();
      }
    },
    [client, load],
  );

  return { state, devices, reload, close };
}
