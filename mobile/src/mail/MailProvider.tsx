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

import { demoConnections } from "../demo/connections";
import type { Account } from "../state/accounts";
import { MailStore, type MailState } from "../state/mailStore";
import { ThemeProvider } from "../theme/ThemeProvider";

export interface Demo {
  /** The person asked to see the app as if it had no connection. */
  readonly offline: boolean;
  readonly setOffline: (value: boolean) => void;
  readonly reset: () => void;
}

interface MailContextValue {
  readonly store: MailStore;
  readonly demo: Demo;
}

const MailContext = createContext<MailContextValue | undefined>(undefined);

export interface MailProviderProps {
  readonly children: ReactNode;
  /** Tests hand in a store that is already open. */
  readonly store?: MailStore;
}

/** Holds the mail of every account, and the demonstration's switches. */
export function MailProvider({ children, store: given }: MailProviderProps) {
  const [store] = useState(() => given ?? new MailStore());
  const [offline, setOffline] = useState(false);
  const reset = useCallback(() => void store.start(demoConnections(Date.now())), [store]);

  useEffect(() => {
    if (given === undefined) reset();
  }, [given, reset]);

  const value = useMemo(
    () => ({ store, demo: { offline, setOffline, reset } }),
    [store, offline, reset],
  );
  return (
    <MailContext value={value}>
      <BrandedTheme>{children}</BrandedTheme>
    </MailContext>
  );
}

function useMailContext(): MailContextValue {
  const value = useContext(MailContext);
  if (value === undefined) throw new Error("the mail hooks need a MailProvider above them");
  return value;
}

export const useMailStore = (): MailStore => useMailContext().store;
export const useDemo = (): Demo => useMailContext().demo;

/** The part of the state a component draws. `select` must return stable values. */
export function useMail<T>(select: (state: MailState) => T): T {
  const store = useMailStore();
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

export function useActiveAccount(): Account | undefined {
  return useMail((state) => state.accounts.find((account) => account.key === state.active));
}

/** Whether to say there is no connection: the phone's own word, or the demo's. */
export function useOffline(): boolean {
  const { offline } = useDemo();
  const network = useNetworkState();
  // Undefined means "not known yet", which is not the same as "no".
  return offline || network.isConnected === false;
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
