import { Pressable, StyleSheet } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "../ui/Icon";

/** The three dots in place of the quote at the end of a message. */
export function QuotedToggle({ open, onPress }: { readonly open: boolean; readonly onPress: () => void }) {
  const { colors } = useTheme();
  const { t } = useStrings();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(open ? "reader.hideTrimmed" : "reader.showTrimmed")}
      accessibilityState={{ expanded: open }}
      hitSlop={12}
      onPress={onPress}
      style={[styles.dots, { backgroundColor: colors.field }]}
    >
      <Icon name="more_horiz" size={22} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  dots: { width: 44, height: 26, borderRadius: 13, alignItems: "center", justifyContent: "center", marginTop: 2 },
});
