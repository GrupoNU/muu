import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useMail, useNotices } from "../mail/MailProvider";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { usePusher } from "./usePusher";

/**
 * Asks once, above the mail that is already there, and says what it is for. The system's own
 * question comes after a yes: it is asked twice at most, and a no to it lasts.
 */
export function NoticesInvite() {
  const { colors } = useTheme();
  const { t } = useStrings();
  const notices = useNotices();
  const { pusher, state } = usePusher();
  // Its server may have opened since.
  const isReady = useMail((mail) => mail.list.status === "ready" && Object.keys(mail.mail).length > 0);
  const [isAsking, setIsAsking] = useState(false);
  if (pusher === undefined || state?.loaded !== true || state.answer !== undefined || state.obstacle !== undefined || !isReady || notices?.isOffered !== true) return null;
  return (
    <View style={[styles.card, { backgroundColor: colors.field }]}>
      <Text accessibilityRole="header" weight="semibold" color="strong">
        {t("phone.notices.ask")}
      </Text>
      <Text size="subject">{t("phone.notices.askBody")}</Text>
      <View style={styles.buttons}>
        <Button
          icon="notifications"
          label={t("phone.notices.yes")}
          disabled={isAsking}
          onPress={() => {
            setIsAsking(true);
            void pusher.enable().finally(() => {
              setIsAsking(false);
            });
          }}
        />
        <Button outlined label={t("phone.notices.later")} disabled={isAsking} onPress={() => void pusher.later()} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 12, marginVertical: 10, padding: 16, borderRadius: 18, gap: 8 },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 4 },
});
