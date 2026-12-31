import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { Text } from "./Text";

/** On every screen of a build that can be looked into (tools/build-apk.mjs). It takes no touches. */
export function OpenBuildMark({ isOpen }: { readonly isOpen: boolean }) {
  const { top } = useSafeAreaInsets();
  const { colors } = useTheme();
  const { t } = useStrings();
  if (!isOpen) return null;
  return (
    <View pointerEvents="none" style={[styles.mark, { top }]}>
      <View style={[styles.pill, { backgroundColor: colors.strong }]}>
        <Text size="note" weight="semibold" style={{ color: colors.background }}>
          {t("phone.openBuild")}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  mark: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  pill: { paddingHorizontal: 10, borderBottomLeftRadius: 8, borderBottomRightRadius: 8 },
});
