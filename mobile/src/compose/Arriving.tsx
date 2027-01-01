import { useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { SignInRecord } from "../accounts/records";
import { REMOVED } from "../accounts/signIns";
import { useStrings } from "../i18n/useStrings";
import { useDemo, useDraftFiles, useMail, useMailStore, useSignIns, useStage, useWriting, useWritten } from "../mail/MailProvider";
import type { Account } from "../state/accounts";
import type { MailState, MailStore } from "../state/mailStore";
import { useTheme } from "../theme/ThemeProvider";
import { IconButton } from "../ui/IconButton";
import { Text } from "../ui/Text";
import { arrivals } from "./phoneArrivals";

/** Accounts that are still opening get this long before a message is begun without them. */
export const PATIENCE_MS = 4000;
/** And before saying that it waits. */
const QUIET_MS = 2500;
/** So many on the screen, one over another. The next one waits for the person to close one. */
const MOST_OPEN = 3;

/** The accounts a message can be written with now. */
export const writers = (store: MailStore, { accounts, mail }: Pick<MailState, "accounts" | "mail">): readonly Account[] =>
  accounts.filter(({ key, readOnly }) => !readOnly && mail[key] !== undefined && store.client(key) !== undefined);

/** Of each account it is known whether a message can be written with it. */
export const isSettled = ({ accounts, mail, trouble }: Pick<MailState, "accounts" | "mail" | "trouble">): boolean =>
  accounts.every(({ key, ref }) => mail[key] !== undefined || trouble[ref.signInId] !== undefined);

/**
 * What waits is of nobody yet, but it is somebody's. It goes when the last account of the
 * phone goes, and with an order to erase, also one that was left halfway the last time.
 */
function useLettingGo(): void {
  const signIns = useSignIns();
  const writing = useWriting();
  const before = useRef<readonly SignInRecord[]>(undefined);
  useEffect(() => {
    if (signIns === undefined) return undefined;
    const look = (): void => {
      const { loaded, signIns: now } = signIns.getState();
      if (!loaded) return;
      const last = before.current;
      before.current = now;
      // One that the person takes off the phone is erased by the same way, and is no order.
      const isLeaving = ({ ended }: SignInRecord): boolean => ended?.reason === REMOVED;
      const isOrdered = (one: SignInRecord): boolean => one.ended?.wipe === true && !isLeaving(one);
      const isNew = ({ id, ended }: SignInRecord): boolean => (last === undefined ? ended?.erased !== true : !last.some((one) => one.id === id && isOrdered(one)));
      const isNobodyLeft = last !== undefined && last.length > 0 && now.every(isLeaving);
      if (!isNobodyLeft && !now.some((one) => isOrdered(one) && isNew(one))) return;
      const staying = new Set(now.filter(({ ended }) => ended?.wipe !== true).map(({ id }) => id));
      arrivals.clear([...writing.getState().drafts.values()].flatMap(({ id, account }) => (staying.has(account.signInId) ? [id] : [])));
    };
    look();
    return signIns.subscribe(look);
  }, [signIns, writing]);
}

/**
 * Opens what another app asked to be written, as soon as there is an account to write it
 * with. Until then it says that it waits, and the person can leave it.
 */
export function Arriving() {
  useLettingGo();
  const router = useRouter();
  const store = useMailStore();
  const writing = useWriting();
  const folder = useDraftFiles();
  const demo = useDemo();
  const stage = useStage();
  const waiting = useSyncExternalStore(arrivals.subscribe, arrivals.getState);
  const isLoaded = useWritten((state) => state.loaded);
  const open = useWritten((state) => state.open);
  const accounts = useMail((state) => state.accounts);
  const mail = useMail((state) => state.mail);
  const trouble = useMail((state) => state.trouble);
  const turnedAway = useSyncExternalStore(arrivals.subscribe, arrivals.getTurnedAway);
  const [seen, setSeen] = useState(0);
  const next = waiting.length === 0 ? undefined : arrivals.next();
  const id = next?.id;
  const [late, setLate] = useState<string>();

  const able = writers(store, { accounts, mail });
  // The invented mail writes to nobody. What somebody shares is not for it. A link in it is.
  const isReal = !demo.on || next?.account !== undefined;
  const isFull = arrivals.countShown(open) >= MOST_OPEN;
  const canOpen = isReal && stage === "mail" && isLoaded && able.length > 0 && (isSettled({ accounts, mail, trouble }) || late === id) && !isFull;

  useEffect(() => {
    if (id === undefined) return undefined;
    const timer = setTimeout(() => { setLate(id); }, PATIENCE_MS);
    return () => { clearTimeout(timer); };
  }, [id]);

  useEffect(() => {
    if (id === undefined || !isLoaded || demo.on) return;
    // It was a draft already when the app was closed: only what was missing is brought.
    if (writing.find(id) === undefined) return;
    arrivals.show(id);
    void arrivals.fill(id, writing, folder);
  }, [id, isLoaded, demo.on, writing, folder]);

  useEffect(() => {
    if (id === undefined || !canOpen || writing.find(id) !== undefined) return;
    const account = arrivals.find(id)?.account;
    arrivals.show(id);
    router.push({ pathname: "/compose", params: { arrival: id, ...(account === undefined ? {} : { account }) } });
  }, [id, canOpen, writing, router]);

  if (turnedAway > seen) return <Held key="away" isNow title="phone.share.turnedAway" why="phone.share.turnedAwayBody" leave="phone.close" onLeave={() => { setSeen(turnedAway); }} />;
  if (id === undefined || canOpen || stage === "starting") return null;
  return <Held key={id} why={!isReal ? "phone.share.leaveDemo" : isFull ? "phone.share.closeOne" : "phone.share.waitingBody"} onLeave={() => { arrivals.close(id); }} />;
}

interface HeldProps {
  readonly title?: "phone.share.waiting" | "phone.share.turnedAway";
  readonly why: "phone.share.leaveDemo" | "phone.share.closeOne" | "phone.share.waitingBody" | "phone.share.turnedAwayBody";
  readonly leave?: "phone.share.discard" | "phone.close";
  /** It will not pass by itself in a moment. */
  readonly isNow?: boolean;
  readonly onLeave: () => void;
}

/** It came, and it waits. Or it was one too many. */
function Held({ title = "phone.share.waiting", why, leave = "phone.share.discard", isNow = false, onLeave }: HeldProps) {
  const { colors } = useTheme();
  const { t } = useStrings();
  const insets = useSafeAreaInsets();
  const [isShown, setIsShown] = useState(isNow);
  useEffect(() => {
    const timer = setTimeout(() => { setIsShown(true); }, QUIET_MS);
    return () => { clearTimeout(timer); };
  }, []);
  if (!isShown) return null;
  return (
    // Under the screen, and not over it: the buttons to sign in with are right there.
    <View style={{ backgroundColor: colors.background, paddingBottom: insets.bottom + 8 }}>
      <View accessibilityLiveRegion="polite" style={[styles.bar, { backgroundColor: colors.snack }]}>
        <View style={styles.words}>
          <Text size="subject" weight="semibold" color="onSnack">
            {t(title)}
          </Text>
          <Text size="note" color="onSnack">
            {t(why)}
          </Text>
        </View>
        <IconButton icon="close" color="onSnack" label={t(leave)} onPress={onLeave} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    marginHorizontal: 12,
    minHeight: 64,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 18,
    paddingRight: 4,
  },
  words: { flex: 1, paddingVertical: 10, gap: 2 },
});
