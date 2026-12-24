import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { RowAction } from "../state/mailStore";
import { isRowUnread, type Row } from "../state/rows";
import { useTheme } from "../theme/ThemeProvider";
import { IconButton } from "../ui/IconButton";
import { Text } from "../ui/Text";

export interface SelectionBarProps {
  readonly rows: readonly Row[];
  readonly canArchive: boolean;
  readonly onAction: (action: RowAction) => void;
  readonly onClose: () => void;
}

/** Takes the search bar's place while conversations are selected. */
export function SelectionBar({ rows, canArchive, onAction, onClose }: SelectionBarProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const unread = rows.some(isRowUnread);
  return (
    <View style={[styles.bar, { backgroundColor: colors.pill }]}>
      <IconButton icon="close" label={t("action.clearSelection")} color="strong" onPress={onClose} />
      <Text
        size="bar"
        weight="medium"
        color="strong"
        lines={1}
        style={styles.count}
        accessibilityLiveRegion="polite"
        accessibilityLabel={format("action.selected", rows.length)}
      >
        {rows.length}
      </Text>
      {canArchive && (
        <IconButton icon="archive" label={t("action.archive")} color="strong" onPress={() => { onAction("archive"); }} />
      )}
      <IconButton icon="delete" label={t("phone.delete")} color="strong" onPress={() => { onAction("delete"); }} />
      <IconButton
        icon={unread ? "mark_email_read" : "mark_email_unread"}
        label={t(unread ? "action.markRead" : "action.markUnread")}
        color="strong"
        onPress={() => { onAction(unread ? "markRead" : "markUnread"); }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row", alignItems: "center", minHeight: 62, paddingHorizontal: 4 },
  count: { flex: 1, paddingLeft: 4 },
});
