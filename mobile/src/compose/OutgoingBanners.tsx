import { formatBytes } from "@muu/core/mail/format";
import { useRouter } from "expo-router";
import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useOffline, useWriting, useWritten } from "../mail/MailProvider";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";
import { namesOf, outgoingOf, reasonKey, type Outgoing } from "./outgoing";

/** Above the list: messages that did not leave yet, and why. */
export function OutgoingBanners() {
  const state = useWritten((current) => current);
  // An hour that passes changes nothing here that an event does not tell.
  const items = outgoingOf(state, new Date().getTime());
  const waiting = items.filter(({ kind }) => kind === "waiting");
  const others = items.filter(({ kind }) => kind !== "waiting");
  return (
    <>
      {others.map((item) => (
        <OutgoingBanner key={item.draft.id} item={item} />
      ))}
      {waiting.map((item, index) => (
        <OutgoingBanner key={item.draft.id} item={item} {...(index === 0 ? { count: waiting.length } : { count: 0 })} />
      ))}
    </>
  );
}

function OutgoingBanner({ item, count = 1 }: { readonly item: Outgoing; readonly count?: number }) {
  const { draft } = item;
  const { colors } = useTheme();
  const { t, format, region, locale } = useStrings();
  const router = useRouter();
  const writing = useWriting();
  const offline = useOffline();
  const progress = useWritten((state) => state.progress);
  const people = namesOf(draft, locale);
  const open = (): void => {
    // Out of its way to the server first; `undo` answers when it is really back.
    if (draft.sending !== undefined) takeBack(writing, draft.id, () => { router.push({ pathname: "/compose", params: { draft: draft.id } }); });
    else router.push({ pathname: "/compose", params: { draft: draft.id } });
  };

  const total = draft.files.reduce((sum, { size }) => sum + size, 0);
  const done = draft.files.reduce((sum, { id, size, blobId }) => sum + (blobId === undefined ? (progress[id] ?? 0) : size), 0);
  const { icon, title, body, action } = ((): { icon: IconName; title: string; body: string; action: string | undefined } => {
    switch (item.kind) {
      case "uploading":
        return {
          icon: "upload",
          title: format("phone.out.uploading", people),
          body: format("phone.out.uploadingBody", formatBytes(done, region), formatBytes(total, region)),
          action: t("action.cancel"),
        };
      case "waiting":
        return {
          icon: "outbox",
          title: count > 0 && offline ? format("phone.out.waiting", count) : format("phone.out.uploading", people),
          body: t("phone.out.waitingBody"),
          action: t("action.cancel"),
        };
      case "checking":
        return { icon: "hourglass_top", title: t("phone.out.checking"), body: t("phone.out.checkingBody"), action: t("action.cancel") };
      case "slow":
        return { icon: "hourglass_top", title: t("phone.out.slow"), body: t("phone.out.slowBody"), action: t("action.cancel") };
      case "refused": {
        const why = t(reasonKey(item.code));
        return {
          icon: "error",
          title: format(item.code === "unknownFate" ? "phone.out.unknown" : "phone.out.refused", people),
          body: item.detail === undefined || item.detail === "" ? why : `${why} (${item.detail})`,
          action: t("phone.out.fix"),
        };
      }
      case "unfinished":
        return { icon: "edit", title: t("phone.out.unfinished"), body: format("phone.out.unfinishedBody", draft.subject), action: t("phone.out.fix") };
    }
  })();
  return (
    <View accessibilityLiveRegion="polite" style={styles.banner}>
      <View style={[styles.circle, { backgroundColor: colors.container }]}>
        <Icon name={icon} size={22} color="onContainer" />
      </View>
      <View style={styles.words}>
        <Text size="subject" weight="semibold" color="strong">
          {title}
        </Text>
        <Text size="small">{body}</Text>
        {item.kind === "uploading" && total > 0 && (
          <View style={[styles.track, { backgroundColor: colors.field }]}>
            <View style={[styles.bar, { backgroundColor: colors.accent, width: `${Math.min(100, (done / total) * 100)}%` }]} />
          </View>
        )}
      </View>
      {action !== undefined && (
        <Pressable accessibilityRole="button" accessibilityLabel={`${action}: ${title}`} onPress={open} style={styles.action}>
          <Text size="subject" weight="semibold" color="link">
            {action}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

/**
 * Calls a message back and says when it really is. That it was too late is said
 * by the bar at the bottom, wherever the person is by then.
 */
export function takeBack(writing: ReturnType<typeof useWriting>, id: string, then: () => void): void {
  const stop = writing.subscribe(() => {
    const { event } = writing.getState();
    if (event?.id !== id) return;
    stop();
    if (event.kind === "back") then();
  });
  writing.undo(id);
}

const styles = StyleSheet.create({
  banner: { flexDirection: "row", alignItems: "center", gap: 14, marginHorizontal: MARGIN, marginTop: 8, minHeight: 60 },
  circle: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0 },
  track: { height: 3, borderRadius: 2, marginTop: 6, overflow: "hidden" },
  bar: { height: 3 },
  action: { minHeight: 48, justifyContent: "center", paddingHorizontal: 6 },
});
