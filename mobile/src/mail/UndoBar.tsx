import { UNDO_WINDOW_MS } from "@muu/core/mail/undo";
import { useIsFocused } from "expo-router";
import { useEffect } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { UndoOffer } from "../state/mailStore";
import { useTheme } from "../theme/ThemeProvider";
import { Text } from "../ui/Text";
import { useMail, useMailStore } from "./MailProvider";
import { whatWasDone } from "./verbs";

/** Says what was done, and takes it back while it is on screen. */
export function UndoBar({ bottom }: { readonly bottom: number }) {
  const offer = useMail((state) => state.undo);
  // Of the screens there are, the one in front says it.
  const front = useIsFocused();
  return offer !== undefined && front && <Offer key={offer.id} offer={offer} bottom={bottom} />;
}

function Offer({ offer, bottom }: { readonly offer: UndoOffer; readonly bottom: number }) {
  const { colors } = useTheme();
  const strings = useStrings();
  const { t } = strings;
  const store = useMailStore();
  const message = whatWasDone(offer, strings);
  const { reversible } = offer;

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
    AccessibilityInfo.announceForAccessibility(reversible ? `${message}. ${t("action.undo")}` : message);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [offer.id, message, reversible, store, t]);

  return (
    <View style={[styles.bar, { bottom, backgroundColor: colors.snack }]}>
      <Text size="subject" color="onSnack" style={styles.message}>
        {message}
      </Text>
      {reversible && <Pressable
        accessibilityRole="button"
        onPress={() => void store.undo()}
        style={({ pressed }) => [styles.button, pressed && styles.pressed]}
      >
        <Text size="subject" weight="semibold" color="onSnack">
          {t("action.undo")}
        </Text>
      </Pressable>}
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
