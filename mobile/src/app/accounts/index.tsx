import { useRouter } from "expo-router";
import { StyleSheet, View } from "react-native";

import { useStrings } from "../../i18n/useStrings";
import { useMail, useMailStore } from "../../mail/MailProvider";
import { MARGIN } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { Card, GroupNote } from "../../ui/Card";
import { CompanyLogo } from "../../ui/CompanyLogo";
import { Screen } from "../../ui/Screen";
import { Text } from "../../ui/Text";
import { Pressable } from "react-native";

export default function AccountsScreen() {
  const { t } = useStrings();
  const router = useRouter();
  const store = useMailStore();
  const accounts = useMail((state) => state.accounts);
  const active = useMail((state) => state.active);
  return (
    <Screen title={t("phone.manageAccounts")} sunk>
      <Card>
        {accounts.map((account) => (
          <Pressable
            key={account.key}
            accessibilityRole="button"
            accessibilityState={{ selected: account.key === active }}
            onPress={() => {
              void store.switchAccount(account.key);
              router.dismissAll();
            }}
            style={styles.account}
          >
            <CompanyLogo account={account} size={42} />
            <View style={styles.fill}>
              <Text weight="semibold" color="strong" lines={1}>
                {account.name}
              </Text>
              <Text size="note" color="muted" lines={1}>
                {account.address}
              </Text>
              {account.key === active && (
                <Text size="note" weight="medium" color="link">
                  {t("phone.activeAccount")}
                </Text>
              )}
            </View>
          </Pressable>
        ))}
      </Card>
      <GroupNote>{t("phone.accountSource")}</GroupNote>
      <View style={styles.add}>
        <Button
          outlined
          icon="person_add"
          label={t("phone.addAccount")}
          onPress={() => {
            router.push("/accounts/add");
          }}
        />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  account: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 72, paddingHorizontal: 18, paddingVertical: 10 },
  fill: { flex: 1, minWidth: 0 },
  add: { margin: MARGIN },
});
