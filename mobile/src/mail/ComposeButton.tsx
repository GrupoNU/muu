import { Platform, Pressable, StyleSheet } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import { Text } from "../ui/Text";

export interface ComposeButtonProps {
  readonly bottom: number;
  readonly onPress: () => void;
}

export function ComposeButton({ bottom, onPress }: ComposeButtonProps) {
  const { colors, largeText } = useTheme();
  const { t } = useStrings();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("phone.compose")}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        largeText ? styles.iconOnly : styles.withText,
        { bottom, backgroundColor: colors.container },
        pressed && styles.pressed,
      ]}
    >
      <Icon name="edit" size={22} color="onContainer" />
      {!largeText && (
        <Text weight="semibold" color="onContainer" style={styles.text}>
          {t("phone.compose")}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    position: "absolute",
    right: MARGIN,
    minHeight: 56,
    borderRadius: Platform.OS === "ios" ? 28 : 18,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    boxShadow: "0 1px 3px rgba(18, 24, 40, 0.2), 0 6px 16px rgba(18, 24, 40, 0.16)",
  },
  withText: { paddingLeft: 16, paddingRight: 20 },
  iconOnly: { paddingHorizontal: 17 },
  text: { fontSize: 15 },
  pressed: { opacity: 0.85 },
});
