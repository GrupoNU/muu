import { StyleSheet, View } from "react-native";

import { useStrings } from "../../i18n/useStrings";
import { Banner } from "../../mail/notices";
import { useTheme } from "../../theme/ThemeProvider";
import { Button } from "../../ui/Button";
import { Lockup } from "../../ui/Cow";
import { Screen } from "../../ui/Screen";
import { Text } from "../../ui/Text";

/**
 * Where an account will be added (epic M5). It shows the approved shape and
 * takes nothing: no address, and above all no password. A password is typed on
 * the company's own page, in the system's browser, and never here (P3).
 */
export default function AddAccountScreen() {
  const { colors } = useTheme();
  const { t } = useStrings();
  return (
    <Screen title="" close>
      <View style={styles.page}>
        <View style={styles.mark}>
          <Lockup />
        </View>
        <Text accessibilityRole="header" size="headline" weight="bold" color="strong" style={styles.title}>
          {t("phone.addTitle")}
        </Text>
        <View style={styles.notice}>
          <Banner icon="schedule" title={t("phone.addNotConnected")} body={t("phone.addNotConnectedBody")} />
        </View>
        <View
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
          style={styles.sample}
        >
          <View style={[styles.field, { borderColor: colors.outline }]}>
            <Text color="muted">{t("phone.addressPlaceholder")}</Text>
          </View>
          <Button disabled label={t("phone.continue")} />
          <Button disabled outlined icon="image" label={t("phone.addScan")} />
        </View>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: 24 },
  mark: { alignItems: "center", paddingTop: 14, paddingBottom: 30 },
  title: { textAlign: "center" },
  notice: { marginHorizontal: -16, marginTop: 16 },
  sample: { gap: 14, marginTop: 24, opacity: 0.6 },
  field: { minHeight: 56, borderWidth: 1.5, borderRadius: 14, justifyContent: "center", paddingHorizontal: 16 },
});
