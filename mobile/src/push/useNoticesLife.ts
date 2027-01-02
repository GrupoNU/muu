import { useEffect, useState } from "react";
import { AppState } from "react-native";

import type { PhoneMail } from "../mail/phoneMail";
import type { PhoneSettingsStore } from "../settings/phoneSettings";
import { noticesOf } from "./noticesOf";
import type { Notices } from "./notices";

/** A few things change at once when an account opens. */
const TOGETHER_MS = 500;

/** Keeps the notices as they should be while the app is open: what they are sent for, and what they still say. */
export function useNoticesLife(phone: PhoneMail | undefined, settings: PhoneSettingsStore, isReady: boolean): Notices | undefined {
  const [notices] = useState(() => (phone === undefined ? undefined : noticesOf(phone, settings)));
  useEffect(() => {
    if (notices === undefined || phone === undefined || !isReady) return undefined;
    const { store, signIns } = phone;
    const { pusher, notices: native } = signIns;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isForced = false;
    const tend = (force = false): void => {
      isForced ||= force;
      clearTimeout(timer);
      timer = setTimeout(() => {
        void notices.tend(isForced);
        isForced = false;
      }, TOGETHER_MS);
    };
    /** What of the store matters here. */
    const lookOf = (): string => {
      const { accounts, mail } = store.getState();
      return JSON.stringify(accounts.map(({ key, address, readOnly, ref }) => [key, address, readOnly, store.client(key)?.currentSession?.state, mail[key]?.mailboxes.map(({ id, role }) => [id, role]), ref.signInId]));
    };
    /** And of what the person says of the notices. */
    const saidOf = (): string => {
      const { answer, folders, isAllowed } = pusher?.getState() ?? {};
      return JSON.stringify([answer, folders, isAllowed]);
    };
    const come = (): void => {
      if (AppState.currentState !== "background") native?.used?.();
      void notices.ask();
      void notices.acts.run();
      tend();
    };
    let look = "";
    let said = saidOf();
    const stops = [
      store.subscribe(() => {
        notices.follow();
        const now = lookOf();
        if (now === look) return;
        look = now;
        tend();
      }),
      pusher?.subscribe(() => {
        const now = saidOf();
        if (now === said) return;
        said = now;
        tend(true);
      }),
      settings.subscribe(() => {
        notices.configure();
      }),
    ];
    const heard = [
      native?.addListener("onToken", () => {
        tend(true);
      }),
      // Nobody may be waiting for it any more: it took its time to arrive.
      native?.addListener("onVerification", () => {
        tend();
      }),
      AppState.addEventListener("change", (state) => {
        if (state === "active") come();
      }),
    ];
    void notices.tidy().catch(() => undefined);
    come();
    return () => {
      clearTimeout(timer);
      for (const stop of stops) stop?.();
      for (const one of heard) one?.remove();
    };
  }, [notices, phone, settings, isReady]);
  return notices;
}
