import type { ComposeIntent } from "@muu/core/mail/quoting";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { ComposeScreen } from "../compose/ComposeScreen";
import { formatDay } from "../compose/ScheduleDialog";
import { useOpening } from "../compose/useOpening";
import { useStrings } from "../i18n/useStrings";
import { Empty } from "../mail/notices";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";

/** A new message, an answer, one passed on, or a draft. What cannot be written says why. */
export default function ComposeRoute() {
  const params = useLocalSearchParams<{ account?: string; email?: string; intent?: string; draft?: string }>();
  const { opening, again, callBack } = useOpening({ ...params, intent: params.intent as ComposeIntent | undefined });
  const { colors } = useTheme();
  const { t, format, region } = useStrings();
  const router = useRouter();
  if (opening.status === "ready") return <ComposeScreen id={opening.id} />;
  const back = (): void => {
    router.back();
  };
  return (
    <Screen close title={t("phone.compose")}>
      <View style={styles.centre}>
        {opening.status === "loading" ? (
          <ActivityIndicator accessibilityLabel={t("reader.loading")} color={colors.accent} />
        ) : opening.status === "scheduled" ? (
          <>
            <Empty title={format("phone.write.isScheduled", formatDay(new Date(opening.sendAt), region))} body={t("phone.write.isScheduledBody")} />
            <View style={styles.actions}>
              <Button label={t("phone.write.cancelAndEdit")} onPress={callBack} />
            </View>
          </>
        ) : opening.status === "readOnly" ? (
          <Empty title={t("phone.readOnly")} body={t("phone.readOnlyBody")} />
        ) : opening.status === "tooLong" ? (
          <Empty title={t("phone.write.tooLong")} body={t("phone.write.tooLongBody")} />
        ) : (
          <>
            <Empty title={t("phone.write.openFailed")} body={t("phone.write.openFailedBody")} />
            <View style={styles.actions}>
              <Button label={t("phone.tryAgain")} onPress={again} />
              <Button outlined label={t("phone.back")} onPress={back} />
            </View>
          </>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  centre: { flex: 1, justifyContent: "center" },
  actions: { paddingHorizontal: 32, gap: 12 },
});
