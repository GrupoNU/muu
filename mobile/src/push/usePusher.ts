import { useSyncExternalStore } from "react";

import { useSignIns } from "../mail/MailProvider";
import type { Pusher, PusherState } from "./pusher";

const never = (): (() => void) => () => undefined;

/** Undefined in an app that was built without notices. */
export function usePusher(): { readonly pusher: Pusher | undefined; readonly state: PusherState | undefined } {
  const pusher = useSignIns()?.pusher;
  return { pusher, state: useSyncExternalStore(pusher?.subscribe ?? never, () => pusher?.getState()) };
}
