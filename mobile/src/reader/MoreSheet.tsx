import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { Dialog } from "../ui/Dialog";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";

export interface MoreSheetProps {
  readonly open: boolean;
  readonly title: string;
  /** Who would be blocked. */
  readonly sender: string;
  readonly onClose: () => void;
  readonly onVerb: (verb: string) => void;
  /** Opened from one message, that can be answered. Undefined: from the conversation, or a mailbox that is only for reading. */
  readonly onReply?: ((intent: "reply" | "replyAll" | "forward") => void) | undefined;
}

/** Answering the message, and the other verbs: their place is final, and what they do arrives with M7. */
export function MoreSheet({ open, title, sender, onClose, onVerb, onReply }: MoreSheetProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const groups = [
    [
      ["schedule", t("snooze.action")],
      ["drive_file_move", t("action.move")],
      ["label", t("label.plural")],
      ["notifications_off", t("mute.action")],
    ],
    [
      ["report", t("action.spam")],
      ["block", format("phone.blockSender", sender)],
    ],
  ] as const;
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
      {groups.map((group) => (
        <View key={group[0][1]} style={[styles.card, { backgroundColor: colors.raised }]}>
          {group.map(([icon, label], index) => (
            <SettingRow
              key={icon}
              icon={icon}
              iconColor="text"
              title={label}
              first={index === 0}
              onPress={() => {
                onVerb(label);
              }}
            />
          ))}
        </View>
      ))}
    </Dialog>
  );
}

const styles = StyleSheet.create({
  grab: { width: 36, height: 4, borderRadius: 2, alignSelf: "center", marginTop: 10, marginBottom: 18 },
  title: { paddingHorizontal: 36, paddingBottom: 12 },
  card: { borderRadius: 22, marginHorizontal: 16, marginBottom: 10, overflow: "hidden" },
});
