import { usePathname, useRouter } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { useOffline, useWriting, useWritten } from "../mail/MailProvider";
import { useTheme } from "../theme/ThemeProvider";
import { Text } from "../ui/Text";
import { takeBack } from "./outgoing";
import { formatDay } from "./ScheduleDialog";
import type { WritingState } from "./writing";

/** How long what happened stays on the screen. */
const SAID_MS = 4000;
/** And one that is waiting for a connection, away from the list. */
const HELD_MS = 8000;

/** The message sent last, while it can be called back or is being. */
function current({ drafts }: WritingState) {
  return [...drafts.values()]
    .filter(({ sending }) => sending !== undefined && sending.stage !== "refused" && sending.stage !== "gone")
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

let visible = false;
const watchers = new Set<() => void>();
const watch = (watcher: () => void): (() => void) => {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
};
function setVisible(now: boolean): void {
  if (now === visible) return;
  visible = now;
  for (const watcher of watchers) watcher();
}

/** Whether the bar is on the screen, for what has to move out of its way. */
export const useSendBar = (): boolean => useSyncExternalStore(watch, () => visible);

/**
 * Over every screen but the one where messages are written: what was just sent,
 * with the button to call it back for as long as the SERVER holds it. The clock
 * here only takes the button away; when it is wrong, the server's answer counts.
 */
export function SendBar() {
  const { colors } = useTheme();
  const { t, format, region } = useStrings();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const path = usePathname();
  const writing = useWriting();
  const offline = useOffline();
  const draft = useWritten(current);
  const event = useWritten((state) => state.event);
  const until = useWritten((state) => (draft === undefined ? undefined : state.undoUntil[draft.id]));
  const waiting = useWritten((state) => draft !== undefined && state.waiting.has(draft.id));
  const [now, setNow] = useState(0);
  const [seen, setSeen] = useState(0);
  const [heldSeen, setHeldSeen] = useState<string>();

  useEffect(() => {
    if (until === undefined) return undefined;
    const timer = setTimeout(() => { setNow(Date.now()); }, Math.max(0, until - Date.now()));
    return () => { clearTimeout(timer); };
  }, [until]);

  const said = ((): string | undefined => {
    if (event === undefined || event.count === seen) return undefined;
    switch (event.kind) {
      case "sent":
        return t("phone.out.sent");
      case "scheduled":
        return format("schedule.scheduled", formatDay(new Date(event.sendAt), region));
      case "tooLate":
        return t("send.cannotUnsend");
      case "saved":
        return t("phone.write.saved");
      case "back":
      case "refused":
      case "resumed":
        return undefined;
    }
  })();
  useEffect(() => {
    if (said === undefined || event === undefined) return undefined;
    AccessibilityInfo.announceForAccessibility(said);
    const { count } = event;
    const timer = setTimeout(() => { setSeen(count); }, SAID_MS);
    return () => { clearTimeout(timer); };
  }, [said, event]);

  const resumed = event?.kind === "resumed" ? event.id : undefined;
  useEffect(() => {
    if (resumed !== undefined) router.push({ pathname: "/compose", params: { draft: resumed } });
  }, [resumed, router]);

  const { sending, id } = draft ?? {};
  const calling = sending?.stop === true;
  // Waiting for a connection or for its files is said above the list, with its own way back.
  const held = sending !== undefined && !calling && (sending.stage === "queued" || waiting);
  const going = sending !== undefined && !held;
  const open = until === undefined || now < until;
  // The list says it for as long as it lasts. Anywhere else, only when it has just been sent.
  const heldHere = held && path !== "/" && heldSeen !== id;
  const text = calling
    ? t(offline ? "phone.out.callingOffline" : "phone.out.calling")
    : heldHere
      ? t(waiting ? "phone.out.held" : "phone.out.sending")
      : going && open
        ? t("phone.out.sending")
        : said;
  const shown = text !== undefined && path !== "/compose";
  useEffect(() => {
    setVisible(shown);
    return () => { setVisible(false); };
  }, [shown]);
  useEffect(() => {
    if (!heldHere || path === "/compose") return undefined;
    const timer = setTimeout(() => { setHeldSeen(id); }, HELD_MS);
    return () => { clearTimeout(timer); };
  }, [heldHere, path, id]);
  if (!shown) return null;
  const action =
    (heldHere || (going && open)) && !calling
      ? { label: t("action.undo"), press: () => { if (id !== undefined) takeBack(writing, id, () => { router.push({ pathname: "/compose", params: { draft: id } }); }); } }
      : event?.kind === "scheduled" && text === said
        ? { label: t("phone.scheduledView"), press: () => { setSeen(event.count); router.push("/scheduled"); } }
        : undefined;
  return (
    <View accessibilityLiveRegion="polite" style={[styles.bar, { bottom: insets.bottom + 8, backgroundColor: colors.snack }]}>
      <Text size="subject" color="onSnack" style={styles.text}>
        {text}
      </Text>
      {action !== undefined && (
        <Pressable accessibilityRole="button" onPress={action.press} style={({ pressed }) => [styles.button, pressed && styles.pressed]}>
          <Text size="subject" weight="semibold" color="onSnack">
            {action.label}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    position: "absolute",
    left: 12,
    right: 12,
    minHeight: 52,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 18,
    paddingRight: 8,
    boxShadow: "0 6px 18px rgba(0, 0, 0, 0.22)",
  },
  text: { flex: 1, paddingVertical: 12 },
  button: { minHeight: 48, justifyContent: "center", paddingHorizontal: 14 },
  pressed: { opacity: 0.7 },
});
