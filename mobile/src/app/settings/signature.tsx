import { useEffect, useRef, useState } from "react";
import { StyleSheet, Switch, TextInput, View } from "react-native";

import { useStrings } from "../../i18n/useStrings";
import { useActiveAccount, useDraftFiles } from "../../mail/MailProvider";
import { useTheme } from "../../theme/ThemeProvider";
import { Card, GroupNote } from "../../ui/Card";
import { Screen } from "../../ui/Screen";
import { SettingRow } from "../../ui/SettingRow";

/** The signature of what is written on this phone. Without one, the account's own goes, as on the web. */
export default function SignatureScreen() {
  const { colors } = useTheme();
  const { t } = useStrings();
  const files = useDraftFiles();
  const account = useActiveAccount();
  const { signInId, accountId } = account?.ref ?? { signInId: undefined, accountId: "" };
  /** Undefined: the account's own. */
  const [text, setText] = useState<string>();
  const loaded = useRef(false);

  useEffect(() => {
    if (signInId === undefined) return;
    void files.settings(signInId).then(({ signatures }) => {
      loaded.current = true;
      setText(signatures[accountId]);
    });
  }, [files, signInId, accountId]);

  const save = (next: string | undefined): void => {
    setText(next);
    if (signInId === undefined || !loaded.current) return;
    void files.setSignature(signInId, accountId, next).catch(() => undefined);
  };

  return (
    <Screen sunk title={t("phone.set.signature")}>
      <Card>
        <SettingRow
          first
          icon="signature"
          title={t("phone.set.signatureOwn")}
          end={
            <Switch
              accessibilityLabel={t("phone.set.signatureOwn")}
              value={text !== undefined}
              onValueChange={(on) => { save(on ? "" : undefined); }}
              trackColor={{ true: colors.accent, false: colors.outline }}
              thumbColor="#ffffff"
            />
          }
        />
        {text !== undefined && (
          <View style={[styles.box, { borderTopColor: colors.line }]}>
            <TextInput
              multiline
              autoFocus={text === ""}
              accessibilityLabel={t("phone.set.signature")}
              placeholder={t("phone.set.signatureHint")}
              placeholderTextColor={colors.muted}
              textAlignVertical="top"
              value={text}
              maxLength={2000}
              onChangeText={save}
              style={[styles.input, { color: colors.strong }]}
            />
          </View>
        )}
      </Card>
      <GroupNote>{t("phone.set.signatureBody")}</GroupNote>
    </Screen>
  );
}

const styles = StyleSheet.create({
  box: { borderTopWidth: 1, padding: 16 },
  input: { minHeight: 110, padding: 0, fontSize: 15.5, lineHeight: 22 },
});
