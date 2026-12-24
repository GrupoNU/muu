import * as Linking from "expo-linking";
import { useNetworkState } from "expo-network";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AppState } from "react-native";

import { nativeMail } from "../../modules/muu-mail";
import { Mailroom } from "../accounts/mailroom";
import type { SignInOutcome, SignIns } from "../accounts/signIns";
import { demoConnections } from "../demo/connections";
import { LiveMail } from "../live/liveMail";
import type { MailFiles } from "../reader/files";
import type { Account, Trouble } from "../state/accounts";
import { MailStore, type MailState } from "../state/mailStore";
import { ThemeProvider } from "../theme/ThemeProvider";

export interface Demo {
  /** The invented mail is on the screen, and no real account is. */
  readonly on: boolean;
  readonly enter: () => void;
  readonly leave: () => void;
  /** The person asked to see the app as if it had no connection. */
  readonly offline: boolean;
  readonly setOffline: (value: boolean) => void;
  readonly reset: () => void;
}

/** What the app has to show: before mail there may be nobody. */
export type Stage = "starting" | "welcome" | "mail" | "storageFailed";

interface MailContextValue {
  readonly store: MailStore;
  readonly signIns: SignIns | undefined;
  readonly files: MailFiles | undefined;
  readonly stage: Stage;
  readonly demo: Demo;
  /** How a sign-in that went on after the app was closed ended, if it failed. */
  readonly resumed: SignInOutcome | undefined;
}

const MailContext = createContext<MailContextValue | undefined>(undefined);

export interface MailProviderProps {
  readonly children: ReactNode;
  /** Every account of this phone. Without it there is only the demonstration. */
  readonly signIns?: SignIns;
  /** Tests hand in a store that is already open. */
  readonly store?: MailStore;
  /** Where attachments go; tests bring a folder in memory. */
  readonly files?: MailFiles | undefined;
}

const NO_SIGN_INS = { loaded: true, signIns: [] } as const;
const never = (): (() => void) => () => undefined;

/** Holds the mail of every account, real or invented. */
export function MailProvider({ children, signIns, store: given, files = nativeMail }: MailProviderProps) {
  const [store] = useState(() => given ?? new MailStore());
  const [demoOn, setDemoOn] = useState(signIns === undefined);
  const [offline, setOffline] = useState(false);
  const [failed, setFailed] = useState(false);
  const [resumed, setResumed] = useState<SignInOutcome>();
  const known = useSyncExternalStore(signIns?.subscribe ?? never, signIns?.getState ?? (() => NO_SIGN_INS));
  const [mailroom] = useState(() => (signIns === undefined ? undefined : new Mailroom(signIns, store)));
  const reset = useCallback(() => void store.start(demoConnections(Date.now())), [store]);

  // The accounts on this phone, and the answer of a page the system closed the
  // app behind.
  useEffect(() => {
    if (signIns === undefined) return undefined;
    const loaded = signIns.load();
    const answer = (url: string | null): void => {
      if (url === null) return;
      // Not before knowing which accounts there are.
      loaded.then(() => signIns.resume(url)).then(
        (outcome) => {
          if (outcome?.kind === "failed") setResumed(outcome);
        },
        () => undefined,
      );
    };
    const subscription = Linking.addEventListener("url", ({ url }) => {
      answer(url);
    });
    loaded.then(
      () => {
        mailroom?.open();
        // Not getInitialURL: when Android closed the app behind the browser, it
        // opens it again as it was first opened, and the answer comes after.
        answer(Linking.getLinkingURL());
        Linking.clearInitialURL();
      },
      () => {
        setFailed(true);
      },
    );
    return () => {
      subscription.remove();
      mailroom?.leave();
    };
  }, [signIns, mailroom]);

  useEffect(() => {
    if (signIns === undefined && given === undefined) reset();
  }, [signIns, given, reset]);

  useLive(store, signIns, signIns !== undefined && !demoOn);

  const enter = useCallback(() => {
    mailroom?.leave();
    setDemoOn(true);
    reset();
  }, [mailroom, reset]);
  const leave = useCallback(() => {
    setDemoOn(false);
    setOffline(false);
    store.close();
    mailroom?.open();
  }, [mailroom, store]);

  const stage: Stage =
    demoOn || known.signIns.length > 0 ? "mail" : failed ? "storageFailed" : known.loaded ? "welcome" : "starting";
  const value = useMemo(
    () => ({
      store,
      signIns,
      files,
      stage,
      resumed,
      demo: { on: demoOn, enter, leave, offline: demoOn && offline, setOffline, reset },
    }),
    [store, signIns, files, stage, resumed, demoOn, enter, leave, offline, reset],
  );
  return (
    <MailContext value={value}>
      <BrandedTheme>{children}</BrandedTheme>
    </MailContext>
  );
}

/** Listens to the servers while the app is in front, and again when the network is back. */
function useLive(store: MailStore, signIns: SignIns | undefined, on: boolean): void {
  const { isConnected } = useNetworkState();
  useEffect(() => {
    if (!on) return undefined;
    const live = new LiveMail(store);
    live.setFront(AppState.currentState !== "background");
    const subscription = AppState.addEventListener("change", (state) => {
      // "inactive" is iOS showing something on top for a moment.
      if (state !== "inactive") live.setFront(state === "active");
      if (state === "active") void signIns?.askAboutEnded();
    });
    // It decides by itself whether an hour went by.
    const hourly = setInterval(() => void signIns?.askAboutEnded(), 10 * 60_000);
    return () => {
      clearInterval(hourly);
      subscription.remove();
      live.close();
    };
  }, [store, signIns, on]);
  useEffect(() => {
    if (!on || isConnected !== true) return;
    void store.reopen();
    void signIns?.sayGoodbye();
  }, [store, signIns, on, isConnected]);
}

function useMailContext(): MailContextValue {
  const value = useContext(MailContext);
  if (value === undefined) throw new Error("the mail hooks need a MailProvider above them");
  return value;
}

export const useMailStore = (): MailStore => useMailContext().store;
/** Undefined on a phone where the app cannot keep files yet. */
export const useMailFiles = (): MailFiles | undefined => useMailContext().files;
export const useDemo = (): Demo => useMailContext().demo;
export const useStage = (): Stage => useMailContext().stage;
export const useResumed = (): SignInOutcome | undefined => useMailContext().resumed;
/** Undefined when the app was built with the demonstration only, as in tests. */
export const useSignIns = (): SignIns | undefined => useMailContext().signIns;

/** The part of the state a component draws. `select` must return stable values. */
export function useMail<T>(select: (state: MailState) => T): T {
  const store = useMailStore();
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

export function useActiveAccount(): Account | undefined {
  return useMail((state) => state.accounts.find((account) => account.key === state.active));
}

/** What keeps an account from being used, if anything. */
export function useTrouble(account: Account | undefined): Trouble | undefined {
  return useMail((state) => (account === undefined ? undefined : state.trouble[account.ref.signInId]));
}

/** Whether to say there is no connection: the phone's own word, or the demo's. */
export function useOffline(): boolean {
  const { on, offline } = useDemo();
  const network = useNetworkState();
  // Undefined means "not known yet", which is not the same as "no".
  return offline || (!on && network.isConnected === false);
}

/**
 * The company's colour, around everything.
 *
 * With every inbox together no company is in charge of the screen, and the
 * app goes back to its own black.
 */
function BrandedTheme({ children }: { readonly children: ReactNode }) {
  const together = useMail((state) => state.view.kind === "allInboxes");
  const account = useActiveAccount();
  const brand = together ? undefined : account?.brand;
  return (
    <ThemeProvider primary={brand?.primary} onPrimary={brand?.onPrimary}>
      {children}
    </ThemeProvider>
  );
}
