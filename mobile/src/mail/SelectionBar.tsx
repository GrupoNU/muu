import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { IconButton } from "../ui/IconButton";
import { MORE_ICON } from "../ui/ScreenHeader";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";
import { useMail, useMailStore } from "./MailProvider";
import type { Triage } from "./useTriage";
import { VERBS, verbsFor, type RowVerb } from "./verbs";

/** The verbs with a button of their own. The others are behind the last one. */
const BUTTONS: ReadonlySet<RowVerb> = new Set(["archive", "delete", "markRead", "markUnread"]);

/** Whether some are chosen: then this bar goes where the other one was. */
export const useSelecting = (): boolean => useMail(({ selection }) => selection.size > 0);

/** Takes the search bar's place while conversations are selected. */
export function SelectionBar({ triage }: { readonly triage: Triage }) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const store = useMailStore();
  // They say which rows are selected, and what can be done to them.
  useMail((state) => state);
  const rows = store.selectedRows();
  const onClose = (): void => {
    store.clearSelection();
  };
  const all = (
    <SettingRow
      first
      icon="check"
      iconColor="text"
      title={t("action.selectAll")}
      onPress={() => {
        triage.close();
        store.selectAll();
      }}
    />
  );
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
      {verbsFor(store, rows)
        .filter((verb) => BUTTONS.has(verb))
        .map((verb) => (
          <IconButton key={verb} icon={VERBS[verb].icon} label={t(VERBS[verb].label)} color="strong" onPress={() => { triage.run(verb, rows); }} />
        ))}
      <IconButton icon={MORE_ICON} label={t("action.more")} color="strong" onPress={() => { triage.more(rows, { extra: all }); }} />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row", alignItems: "center", minHeight: 62, paddingHorizontal: 4 },
  count: { flex: 1, paddingLeft: 4 },
});
