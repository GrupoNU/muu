import { fetchScheduled, type ScheduledSend } from "@muu/core/mail/scheduled";
import { cancelSubmissionOf } from "@muu/core/mail/delivery";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";

import { formatDay } from "../compose/ScheduleDialog";
import { useStrings } from "../i18n/useStrings";
import { useActiveAccount, useMail, useMailStore } from "../mail/MailProvider";
import { Empty } from "../mail/notices";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { Text } from "../ui/Text";

/** What leaves by itself later, soonest first. The list is the server's, and so are the clocks. */
export default function ScheduledScreen() {
  const { colors } = useTheme();
  const { t, region } = useStrings();
  const router = useRouter();
  const store = useMailStore();
  const account = useActiveAccount();
  const undoSeconds = useMail((state) => (account === undefined ? undefined : state.mail[account.key]?.undoSeconds)) ?? 30;
  const [items, setItems] = useState<readonly ScheduledSend[] | "failed">();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<readonly ScheduledSend[] | "failed"> => {
    const client = account === undefined ? undefined : store.client(account.key);
    if (account === undefined || client === undefined) return "failed";
    return fetchScheduled(client, account.ref.accountId, { now: Date.now(), undoWindowSeconds: undoSeconds }).catch(() => "failed" as const);
  }, [store, account, undoSeconds]);
  useEffect(() => {
    let here = true;
    void load().then((found) => {
      if (here) setItems(found);
    });
    return () => {
      here = false;
    };
  }, [load]);

  const cancel = async ({ id, emailId }: ScheduledSend, edit: boolean): Promise<void> => {
    const client = account === undefined ? undefined : store.client(account.key);
    if (account === undefined || client === undefined) return;
    setBusy(true);
    try {
      if (!(await cancelSubmissionOf(client, account.ref.accountId, id, emailId))) throw new Error("refused");
      if (edit) router.replace({ pathname: "/compose", params: { account: account.key, email: emailId, intent: "draft" } });
      void store.hear(account.key);
    } catch {
      Alert.alert(t("phone.scheduledFailed"));
    } finally {
      setBusy(false);
      setItems(await load());
    }
  };

  return (
    <Screen title={t("schedule.viewName")}>
      {items === undefined ? (
        <View style={styles.centre}>
          <ActivityIndicator accessibilityLabel={t("list.loading")} color={colors.accent} />
        </View>
      ) : items === "failed" ? (
        <View style={styles.centre}>
          <Empty title={t("phone.scheduledLoadFailed")} />
        </View>
      ) : items.length === 0 ? (
        <View style={styles.centre}>
          <Empty title={t("schedule.empty")} />
        </View>
      ) : (
        <>
          <Text size="small" color="muted" style={styles.explain}>
            {t("schedule.explain")}
          </Text>
          {items.map((item) => (
            <View key={item.id} style={[styles.item, { borderTopColor: colors.line }]}>
              <Text weight="semibold" color="strong">
                {item.recipients.join(", ") || t("schedule.noRecipients")}
              </Text>
              <Text size="subject">{item.subject || t("list.noSubject")}</Text>
              <Text size="note" color="muted">
                {formatDay(new Date(item.sendAt), region)}
              </Text>
              {/* The server went back to a backup, and this is what it does not know. */}
              {(item.mayHaveLeft || item.restored) && (
                <View accessible style={[styles.doubt, { backgroundColor: colors.caution, borderColor: colors.cautionLine }]}>
                  <Text size="small">{t(item.mayHaveLeft ? "schedule.mayHaveLeft" : "schedule.restored")}</Text>
                </View>
              )}
              <View style={styles.actions}>
                <Button outlined disabled={busy} label={t("schedule.cancel")} onPress={() => void cancel(item, false)} />
                <Button outlined disabled={busy} label={t("phone.write.edit")} onPress={() => void cancel(item, true)} />
              </View>
            </View>
          ))}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  centre: { flex: 1, justifyContent: "center" },
  explain: { paddingHorizontal: MARGIN, paddingBottom: 12 },
  item: { borderTopWidth: 1, paddingHorizontal: MARGIN, paddingVertical: 14, gap: 2 },
  doubt: { borderWidth: 1, borderRadius: 14, padding: 12, marginTop: 8 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 10, paddingTop: 10 },
});
