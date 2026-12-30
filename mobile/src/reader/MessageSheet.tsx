import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { Dialog } from "../ui/Dialog";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";

export interface MessageSheetProps {
  readonly open: boolean;
  /** Whose message it is: the menu of the conversation looks the same. */
  readonly title: string;
  readonly inTrash: boolean;
  readonly onClose: () => void;
  readonly onDelete: () => void;
  /** Undefined in a mailbox that is only for reading. */
  readonly onReply: ((intent: "reply" | "replyAll" | "forward") => void) | undefined;
}

/** What can be done with one message of a conversation, and not with the rest. */
export function MessageSheet({ open, title, inTrash, onClose, onDelete, onReply }: MessageSheetProps) {
  const { colors } = useTheme();
  const { t } = useStrings();
  return (
    <Dialog open={open} onClose={onClose} from="bottom">
      <View style={[styles.grab, { backgroundColor: colors.outline }]} />
      <Text size="small" weight="medium" color="muted" lines={1} style={styles.title}>
        {title}
      </Text>
      {onReply !== undefined && (
        <View style={[styles.card, { backgroundColor: colors.raised }]}>
          <SettingRow first icon="reply" iconColor="text" title={t("action.reply")} onPress={() => { onReply("reply"); }} />
          <SettingRow icon="reply_all" iconColor="text" title={t("action.replyAll")} onPress={() => { onReply("replyAll"); }} />
          <SettingRow icon="forward" iconColor="text" title={t("action.forward")} onPress={() => { onReply("forward"); }} />
        </View>
      )}
      <View style={[styles.card, { backgroundColor: colors.raised }]}>
        <SettingRow first icon="delete" iconColor="text" title={t(inTrash ? "phone.eraseMessage" : "phone.deleteMessage")} onPress={onDelete} />
      </View>
    </Dialog>
  );
}

const styles = StyleSheet.create({
  grab: { width: 36, height: 4, borderRadius: 2, alignSelf: "center", marginTop: 10, marginBottom: 18 },
  title: { paddingHorizontal: 36, paddingBottom: 12 },
  card: { borderRadius: 22, marginHorizontal: 16, marginBottom: 10, overflow: "hidden" },
});
