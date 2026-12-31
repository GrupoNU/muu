import { SECTION_TITLE_KEYS, SHORTCUT_HELP, SHORTCUT_SECTIONS } from "@muu/core/keyboard/shortcuts";
import { useState } from "react";
import { StyleSheet, Switch, View } from "react-native";

import { useStrings, type Translator } from "../../i18n/useStrings";
import { useActiveAccount, useMail, useMailStore } from "../../mail/MailProvider";
import { useTheme } from "../../theme/ThemeProvider";
import { MARGIN } from "../../theme/tokens";
import { Card, GroupNote, GroupTitle } from "../../ui/Card";
import { Screen } from "../../ui/Screen";
import { SettingRow } from "../../ui/SettingRow";
import { Text } from "../../ui/Text";

/** Of the table, what the phone does not have: its search box and its toolbar are the system's to walk. */
const NOT_HERE: ReadonlySet<string> = new Set([
  "shortcuts.conversationNext", "shortcuts.conversationPrevious", "shortcuts.focusToolbar",
  "shortcuts.searchLeave", "shortcuts.searchRun", "shortcuts.searchSuggestions",
]);

type Key = Parameters<Translator["t"]>[0];

/** What the keys of an external keyboard do: the table of the webmail, and the same preference. */
export default function KeyboardScreen() {
  const { colors } = useTheme();
  const { t } = useStrings();
  const store = useMailStore();
  const account = useActiveAccount();
  const isOn = useMail((state) => (account === undefined ? undefined : state.mail[account.key]?.shortcuts));
  const [failed, setFailed] = useState(false);
  return (
    <Screen sunk title={t("settings.keyboard.label")}>
      <Card>
        <SettingRow
          first
          icon="keyboard"
          title={t("settings.keyboard.label")}
          end={
            <Switch
              accessibilityLabel={t("settings.keyboard.label")}
              disabled={isOn === undefined}
              value={isOn ?? true}
              onValueChange={(keyboardShortcuts) => {
                if (account !== undefined) void store.setPreference(account.key, { keyboardShortcuts }).then((saved) => { setFailed(!saved); });
              }}
              trackColor={{ true: colors.accent, false: colors.outline }}
              thumbColor="#ffffff"
            />
          }
        />
      </Card>
      {failed && <GroupNote>{t("phone.set.failed")}</GroupNote>}
      <GroupNote>{t("phone.set.keyboardBody")}</GroupNote>
      {SHORTCUT_SECTIONS.map((section) => (
        <View key={section}>
          <GroupTitle>{t(SECTION_TITLE_KEYS[section] as Key)}</GroupTitle>
          <Card>
            {SHORTCUT_HELP.filter((entry) => entry.section === section && !NOT_HERE.has(entry.descriptionKey)).map(({ keys, descriptionKey }, index) => (
              <View key={descriptionKey} accessible style={[styles.row, { borderTopColor: index === 0 ? "transparent" : colors.line }]}>
                <Text size="message" style={styles.fill}>
                  {t(descriptionKey as Key)}
                </Text>
                {keys.map((name) => (
                  <Text key={name} size="message" weight="semibold" color="strong" style={{ ...styles.key, borderColor: colors.outline }}>
                    {name}
                  </Text>
                ))}
              </View>
            ))}
          </Card>
        </View>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 48, paddingHorizontal: MARGIN, paddingVertical: 6, borderTopWidth: 1 },
  key: { minWidth: 28, paddingHorizontal: 7, paddingVertical: 2, borderWidth: 1, borderRadius: 6, textAlign: "center" },
});
