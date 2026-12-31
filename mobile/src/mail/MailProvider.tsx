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
import { AddressBook } from "../compose/addressBook";
import { deskFor } from "../compose/desk";
import { DraftFiles, type DraftFolder } from "../compose/draftFiles";
import { MemoryWriting } from "../compose/memoryWriting";
import type { KeptState, OwnDrafts } from "../compose/ownDrafts";
import { drafts } from "../compose/phoneFiles";
import { Writing, type WritingState } from "../compose/writing";
import { demoConnections } from "../demo/connections";
import { LiveMail } from "../live/liveMail";
import { KEEP_MS, type MailFiles } from "../reader/files";
import type { PhoneSettings, PhoneSettingsStore } from "../settings/phoneSettings";
import { inMemory, RecentSearches } from "../settings/recentSearches";
import { thisPhonesSearches, thisPhonesSettings } from "../settings/thisPhone";
import { accountKey, type Account, type Trouble } from "../state/accounts";
import type { Notices } from "../push/notices";
import { useNoticesLife } from "../push/useNoticesLife";
import type { KeptMails } from "../state/keptMail";
import { MailStore, type MailState } from "../state/mailStore";
import { ThemeProvider } from "../theme/ThemeProvider";
import { BarClock } from "./BarClock";
import { phoneMailOf, type PhoneMail } from "./phoneMail";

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
  readonly writing: Writing;
  readonly drafts: DraftFolder;
  readonly book: AddressBook;
  readonly settings: PhoneSettingsStore;
  readonly searches: RecentSearches;
  readonly notices: Notices | undefined;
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
  /** Where what somebody writes is kept. */
  readonly drafts?: DraftFolder;
  /** What is set on this phone, for every account. */
  readonly settings?: PhoneSettingsStore;
  /** What was looked for in each account. */
  readonly searches?: RecentSearches;
}

const NO_SIGN_INS = { loaded: true, signIns: [] } as const;
const never = (): (() => void) => () => undefined;

/** Holds the mail of every account, real or invented. */
export function MailProvider({ children, signIns, store: given, files = nativeMail, drafts: ownDrafts, settings = thisPhonesSettings, searches: keptSearches }: MailProviderProps) {
  // One for the life of the app: what is done from a notice, without these screens, goes through it too.
  const [phone] = useState(() => (given === undefined && signIns !== undefined ? phoneMailOf(signIns) : undefined));
  const [store] = useState(() => given ?? phone?.store ?? new MailStore());
  const kept = ownDrafts ?? signIns?.drafts ?? drafts;
  const [demoOn, setDemoOn] = useState(signIns === undefined);
  const [offline, setOffline] = useState(false);
  const [failed, setFailed] = useState(false);
  const [resumed, setResumed] = useState<SignInOutcome>();
  const known = useSyncExternalStore(signIns?.subscribe ?? never, signIns?.getState ?? (() => NO_SIGN_INS));
  const [mailroom] = useState(() => (signIns === undefined ? undefined : (phone?.mailroom ?? new Mailroom(signIns, store))));
  const reset = useCallback(() => void store.start(demoConnections(Date.now())), [store]);

  // The accounts on this phone, and the answer of a page the system closed the
  // app behind.
  useEffect(() => {
    if (signIns === undefined) return undefined;
    const loaded = phone?.load() ?? signIns.load();
    let release: (() => void) | undefined;
    let isOver = false;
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
        if (isOver) return;
        if (phone === undefined) mailroom?.open();
        else release = phone.use();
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
      isOver = true;
      if (phone === undefined) mailroom?.leave();
      release?.();
    };
  }, [signIns, mailroom, phone]);

  useEffect(() => {
    if (signIns === undefined && given === undefined) reset();
  }, [signIns, given, reset]);

  useLive(store, signIns, signIns !== undefined && !demoOn, phone?.kept);
  useClearFiles(files);
  const [book] = useState(() => new AddressBook(store));
  // The demonstration writes in memory, apart from the real drafts, and leaves nothing.
  const [desks] = useState(() => {
    const invented = new DraftFiles(new MemoryWriting());
    return {
      real: { folder: kept, writing: phone !== undefined && ownDrafts === undefined ? phone.writing : new Writing(deskFor(store, kept)) },
      demo: { folder: invented, writing: new Writing(deskFor(store, invented)) },
    };
  });
  const { writing, folder } = demoOn ? desks.demo : desks.real;
  const [realSearches] = useState(() => keptSearches ?? (signIns === undefined ? new RecentSearches(inMemory()) : thisPhonesSearches()));
  const [demoSearches] = useState(() => new RecentSearches(inMemory()));
  const searches = demoOn && signIns !== undefined ? demoSearches : realSearches;
  useEffect(() => {
    // Not while nobody knows which sign-ins there are.
    if (signIns === undefined || !known.loaded) return;
    realSearches.keepOnly(known.signIns.flatMap((item) => ("ended" in item && item.ended?.wipe ? [] : [item.id])));
  }, [signIns, known, realSearches]);
  useWritingLife(writing, store, demoOn ? DEMO_SIGN_INS : known.loaded ? known.signIns : undefined, writing === phone?.writing ? phone : undefined);
  const notices = useNoticesLife(phone, settings, known.loaded && !demoOn);

  const enter = useCallback(() => {
    if (phone === undefined) mailroom?.leave();
    else phone.lend();
    setDemoOn(true);
    reset();
  }, [mailroom, phone, reset]);
  const leave = useCallback(() => {
    setDemoOn(false);
    setOffline(false);
    if (phone !== undefined) {
      phone.takeBack();
      return;
    }
    store.close();
    mailroom?.open();
  }, [mailroom, phone, store]);

  const stage: Stage =
    demoOn || known.signIns.length > 0 ? "mail" : failed ? "storageFailed" : known.loaded ? "welcome" : "starting";
  const value = useMemo(
    () => ({
      store,
      signIns,
      files,
      writing,
      drafts: folder,
      book,
      settings,
      searches,
      notices,
      stage,
      resumed,
      demo: { on: demoOn, enter, leave, offline: demoOn && offline, setOffline, reset },
    }),
    [store, signIns, files, writing, folder, book, settings, searches, notices, stage, resumed, demoOn, enter, leave, offline, reset],
  );
  return (
    <MailContext value={value}>
      <BrandedTheme>
        {children}
        <BarClock />
      </BrandedTheme>
    </MailContext>
  );
}

/**
 * What messages brought does not stay in clear while the app is behind. What is on the screen
 * is there when the person comes back, for the hour that everything has; and if Android
 * closes the app meanwhile, all of it goes when it starts (MailFiles.kt).
 */
function useClearFiles(files: MailFiles | undefined): void {
  useEffect(() => {
    if (files === undefined) return undefined;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "inactive") files.clean(KEEP_MS).catch(() => undefined);
    });
    return () => {
      subscription.remove();
    };
  }, [files]);
}

/** Listens to the servers while the app is in front, and again when the network is back. With it goes what the phone keeps. */
function useLive(store: MailStore, signIns: SignIns | undefined, on: boolean, kept: KeptMails | undefined): void {
  const { isConnected, isInternetReachable, type } = useNetworkState();
  useEffect(() => {
    if (!on) return undefined;
    const live = new LiveMail(store);
    const setFront = (front: boolean): void => {
      kept?.setFront(front);
      live.setFront(front);
    };
    setFront(AppState.currentState !== "background");
    const forgetting = signIns?.onMemory(() => {
      kept?.letGo(store.shownAccounts());
    });
    const subscription = AppState.addEventListener("change", (state) => {
      // "inactive" is iOS showing something on top for a moment.
      if (state !== "inactive") setFront(state === "active");
      if (state === "active") void signIns?.askAboutEnded();
    });
    // It decides by itself whether an hour went by.
    const hourly = setInterval(() => void signIns?.askAboutEnded(), 10 * 60_000);
    return () => {
      clearInterval(hourly);
      subscription.remove();
      forgetting?.();
      live.close();
      kept?.setFront(false);
    };
  }, [store, signIns, on, kept]);
  useEffect(() => {
    // Another network, or none: what it costs changed too.
    if (on) kept?.networkChanged();
  }, [on, kept, isConnected, isInternetReachable, type]);
  useEffect(() => {
    if (!on || isConnected !== true) return;
    void store.reopen();
    void signIns?.sayGoodbye();
  }, [store, signIns, on, isConnected]);
}

const DEMO_SIGN_INS: readonly { readonly id: string }[] = [];

/**
 * Reads what was being written once the accounts are known, and goes on with it
 * whenever there may be a way again: the app comes to the front, the network or
 * an account comes back. When the app leaves the screen, everything is stored.
 */
function useWritingLife(writing: Writing, store: MailStore, signIns: readonly { readonly id: string }[] | undefined, phone: PhoneMail | undefined): void {
  const { isConnected } = useNetworkState();
  const ready = signIns !== undefined;
  useEffect(() => {
    if (!ready) return undefined;
    void (phone?.write() ?? writing.load(signIns.map(({ id }) => id)));
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") writing.resume();
      else void writing.leaveScreen();
    });
    let open = "";
    const unfollow = store.subscribe(() => {
      const { accounts } = store.getState();
      const now = accounts.filter(({ ref }) => store.reach(ref) !== undefined).map(({ key }) => key).join();
      if (now === open) return;
      open = now;
      writing.resume();
    });
    let told = 0;
    let handed = writing.getState().undoUntil;
    const unhear = writing.subscribe(() => {
      const { event, drafts: held, undoUntil } = writing.getState();
      if (undoUntil !== handed) {
        // The server has one more, and moved it to Sent.
        for (const id of Object.keys(undoUntil)) {
          const sent = id in handed ? undefined : held.get(id);
          if (sent !== undefined) void store.hear(accountKey(sent.account));
        }
        handed = undoUntil;
      }
      if (event === undefined || event.count === told) return;
      told = event.count;
      // Folders and lists follow, also where no server announces changes.
      const draft = held.get(event.id);
      if (draft !== undefined) void store.hear(accountKey(draft.account));
    });
    return () => {
      subscription.remove();
      unfollow();
      unhear();
      writing.close();
    };
    // The list of accounts changes; what they were writing is read once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [writing, store, ready, phone]);
  useEffect(() => {
    if (ready && isConnected === true) writing.resume();
  }, [writing, ready, isConnected]);
}

function useMailContext(): MailContextValue {
  const value = useContext(MailContext);
  if (value === undefined) throw new Error("the mail hooks need a MailProvider above them");
  return value;
}

export const useMailStore = (): MailStore => useMailContext().store;
/** Undefined on a phone where the app cannot keep files yet. */
export const useMailFiles = (): MailFiles | undefined => useMailContext().files;
export const useWriting = (): Writing => useMailContext().writing;
/** What the person set for writing on this phone. */
export const useDraftFiles = (): DraftFolder => useMailContext().drafts;
/** What somebody was writing and is kept apart. Undefined on a phone without stores. */
export const useOwnDrafts = (): OwnDrafts | undefined => useMailContext().signIns?.own;
const NOTHING_KEPT: KeptState = { apart: [], shut: new Map(), isLost: false };
export function useKept(): KeptState {
  const own = useOwnDrafts();
  return useSyncExternalStore(own?.subscribeKept ?? never, own?.getKept ?? (() => NOTHING_KEPT));
}
export const useAddressBook = (): AddressBook => useMailContext().book;
/** The part of what is being written that a component draws. `select` must return stable values. */
export function useWritten<T>(select: (state: WritingState) => T): T {
  const writing = useWriting();
  return useSyncExternalStore(writing.subscribe, () => select(writing.getState()));
}
export const usePhoneSettingsStore = (): PhoneSettingsStore => useMailContext().settings;
export function usePhoneSettings(): PhoneSettings {
  const settings = usePhoneSettingsStore();
  return useSyncExternalStore(settings.subscribe, settings.getState);
}
/** The searches of these accounts, and how to change them. */
export function useRecentSearches(accounts: readonly Account[]): { readonly recent: readonly string[]; readonly store: RecentSearches } {
  const { searches } = useMailContext();
  const state = useSyncExternalStore(searches.subscribe, searches.getState);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const recent = useMemo(() => searches.of(accounts.map(({ ref }) => ref)), [searches, state, accounts]);
  return { recent, store: searches };
}
/** Undefined in an app, or on a phone, that has none with the app closed. */
export const useNotices = (): Notices | undefined => useMailContext().notices;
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
  const together = useMail((state) => (state.behind ?? state).view.kind === "allInboxes");
  const account = useActiveAccount();
  const brand = together ? undefined : account?.brand;
  return (
    <ThemeProvider primary={brand?.primary} onPrimary={brand?.onPrimary}>
      {children}
    </ThemeProvider>
  );
}
