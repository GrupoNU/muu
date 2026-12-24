import { UNDO_WINDOW_MS } from "@muu/core/mail/undo";
import { useEffect } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { UndoOffer } from "../state/mailStore";
import { useTheme } from "../theme/ThemeProvider";
import { Text } from "../ui/Text";
import { useMailStore } from "./MailProvider";

/** Says what was done, and takes it back while it is on screen. */
export function UndoBar({ offer, bottom }: { readonly offer: UndoOffer; readonly bottom: number }) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const store = useMailStore();
  const message = format(offer.kind === "archive" ? "phone.archived" : "phone.trashed", offer.count);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    // The system knows when somebody needs longer to reach a button.
    void AccessibilityInfo.getRecommendedTimeoutMillis(UNDO_WINDOW_MS)
      .catch(() => UNDO_WINDOW_MS)
      .then((delay) => {
        if (gone) return;
        timer = setTimeout(() => {
          store.dismissUndo(offer.id);
        }, delay);
      });
    AccessibilityInfo.announceForAccessibility(`${message}. ${t("action.undo")}`);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [offer.id, message, store, t]);

  return (
    <View style={[styles.bar, { bottom, backgroundColor: colors.snack }]}>
      <Text size="subject" color="onSnack" style={styles.message}>
        {message}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => void store.undo()}
        style={({ pressed }) => [styles.button, pressed && styles.pressed]}
      >
        <Text size="subject" weight="semibold" color="onSnack">
          {t("action.undo")}
        </Text>
      </Pressable>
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
  message: { flex: 1, paddingVertical: 12 },
  button: { minHeight: 48, justifyContent: "center", paddingHorizontal: 14 },
  pressed: { opacity: 0.7 },
});
