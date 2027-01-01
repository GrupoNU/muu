import type { ComposeIntent } from "@muu/core/mail/quoting";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { ComposeScreen } from "../compose/ComposeScreen";
import { formatDay } from "../compose/ScheduleDialog";
import { arrivals } from "../compose/phoneArrivals";
import { useOpening } from "../compose/useOpening";
import { useStrings } from "../i18n/useStrings";
import { Empty } from "../mail/notices";
import type { Account, AccountKey } from "../state/accounts";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Card, GroupTitle } from "../ui/Card";
import { Screen } from "../ui/Screen";
import { SettingRow } from "../ui/SettingRow";

/** A new message, an answer, one passed on, or a draft. What cannot be written says why. */
export default function ComposeRoute() {
  const params = useLocalSearchParams<{ account?: string; email?: string; intent?: string; draft?: string; arrival?: string }>();
  const { opening, again, callBack, choose } = useOpening({ ...params, intent: params.intent as ComposeIntent | undefined });
  const { colors } = useTheme();
  const { t, format, region } = useStrings();
  const router = useRouter();
  if (opening.status === "ready") return <ComposeScreen id={opening.id} />;
  if (opening.status === "choose") return <WhoWrites accounts={opening.accounts} onChoose={choose} onLeave={() => { arrivals.close(params.arrival ?? ""); }} />;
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
            {opening.status === "notWhole" ? (
              <Empty title={t("phone.write.notWhole")} body={t("phone.write.notWholeBody")} />
            ) : (
              <Empty title={t("phone.write.openFailed")} body={t("phone.write.openFailedBody")} />
            )}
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

/** Somebody shared something, and there is more than one account. Closing this leaves it. */
function WhoWrites({ accounts, onChoose, onLeave }: { readonly accounts: readonly Account[]; readonly onChoose: (account: AccountKey) => void; readonly onLeave: () => void }) {
  const { t } = useStrings();
  const chosen = useRef(false);
  useEffect(
    () => () => {
      if (!chosen.current) onLeave();
    },
    // Only when the screen goes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  return (
    <Screen close sunk title={t("phone.compose")}>
      <GroupTitle>{t("phone.share.from")}</GroupTitle>
      <Card>
        {accounts.map(({ key, name, address }, index) => (
          <SettingRow key={key} first={index === 0} icon="signature" title={address} {...(name === address ? {} : { body: name })} onPress={() => { chosen.current = true; onChoose(key); }} />
        ))}
      </Card>
    </Screen>
  );
}

const styles = StyleSheet.create({
  centre: { flex: 1, justifyContent: "center" },
  actions: { paddingHorizontal: 32, gap: 12 },
});
