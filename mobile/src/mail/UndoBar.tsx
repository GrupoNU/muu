import { useIsFocused } from "expo-router";
import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { Text } from "../ui/Text";
import { useMail, useMailStore } from "./MailProvider";
import { whatFailed, whatWasDone } from "./verbs";

/**
 * Says what was done, and takes it back while it is on screen. And what did not go
 * well, that may be of an action before that one: each has its own line.
 */
export function UndoBar({ bottom }: { readonly bottom: number }) {
  const strings = useStrings();
  const { t } = strings;
  const store = useMailStore();
  const offer = useMail((state) => state.undo);
  const failure = useMail((state) => state.failure);
  // Of the screens there are, the one in front says it.
  const front = useIsFocused();
  if (!front || (offer === undefined && failure === undefined)) return null;
  return (
    <View pointerEvents="box-none" style={[styles.bars, { bottom }]}>
      {failure !== undefined && <Line text={whatFailed(failure, strings)} />}
      {offer !== undefined && (
        <Line text={whatWasDone(offer, strings)} {...(offer.reversible ? { button: t("action.undo"), onPress: () => void store.undo() } : {})} />
      )}
    </View>
  );
}

/** How much room these take, for what has to move out of their way. */
export function useBarsHeight(): number {
  return useMail(({ undo, failure }) => (undo === undefined ? 0 : 64) + (failure === undefined ? 0 : 84));
}

function Line({ text, button, onPress }: { readonly text: string; readonly button?: string; readonly onPress?: () => void }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.bar, { backgroundColor: colors.snack }]}>
      <Text size="subject" color="onSnack" style={styles.message}>
        {text}
      </Text>
      {button !== undefined && (
        <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.button, pressed && styles.pressed]}>
          <Text size="subject" weight="semibold" color="onSnack">
            {button}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bars: { position: "absolute", left: 12, right: 12, gap: 8 },
  bar: {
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
