import { useRouter } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";

import { onlyHere } from "../../compose/outgoing";
import { useStrings } from "../../i18n/useStrings";
import { useDemo, useKept, useMail, useMailStore, useSignIns, useWritten } from "../../mail/MailProvider";
import { Banner } from "../../mail/notices";
import type { Account } from "../../state/accounts";
import { useTheme } from "../../theme/ThemeProvider";
import { MARGIN } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { Card, GroupNote } from "../../ui/Card";
import { CompanyLogo } from "../../ui/CompanyLogo";
import { Dialog } from "../../ui/Dialog";
import { Screen } from "../../ui/Screen";
import { Text } from "../../ui/Text";

export default function AccountsScreen() {
  const { t, format } = useStrings();
  const router = useRouter();
  const store = useMailStore();
  const demo = useDemo();
  const signIns = useSignIns();
  const accounts = useMail((state) => state.accounts);
  const active = useMail((state) => state.active);
  const written = useWritten((state) => state);
  const { shut } = useKept();
  const [leaving, setLeaving] = useState<Account>();
  const [result, setResult] = useState<string>();
  const undone = useMail(() => (leaving === undefined ? 0 : store.unsentOf(leaving.ref.signInId)));
  // One sign-in may open several accounts, and they leave together.
  const addresses = (account: Account): string =>
    accounts
      .filter(({ ref }) => ref.signInId === account.ref.signInId)
      .map(({ address }) => address)
      .join(", ");

  const remove = async (account: Account): Promise<void> => {
    setLeaving(undefined);
    const names = addresses(account);
    setResult(t("phone.removing"));
    const gone = (await signIns?.remove(account.ref.signInId)) ?? false;
    const words = gone ? format("phone.removed", names) : t("phone.removeFailed");
    setResult(words);
    AccessibilityInfo.announceForAccessibility(words);
  };

  return (
    <Screen title={t("phone.manageAccounts")} sunk>
      {result !== undefined && (
        <View style={styles.result}>
          <Banner icon="shield" title={result} />
        </View>
      )}
      <Card>
        {accounts.map((account) => (
          <View key={account.key} style={styles.row}>
            <Pressable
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
                {account.address !== account.name && (
                  <Text size="note" color="muted" lines={1}>
                    {account.address}
                  </Text>
                )}
                {account.key === active && (
                  <Text size="note" weight="medium" color="link">
                    {t("phone.activeAccount")}
                  </Text>
                )}
              </View>
            </Pressable>
            {!demo.on && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={format("phone.removeNamed", account.address)}
                onPress={() => {
                  setLeaving(account);
                }}
                style={styles.remove}
              >
                <Text size="message" weight="semibold" color="link">
                  {t("phone.remove")}
                </Text>
              </Pressable>
            )}
          </View>
        ))}
      </Card>
      {demo.on && <GroupNote>{t("phone.accountSource")}</GroupNote>}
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
      <RemoveDialog
        addresses={leaving === undefined ? undefined : addresses(leaving)}
        // What is closed cannot be counted.
        isClosed={leaving !== undefined && signIns?.own !== undefined && (signIns.find(leaving.ref.signInId)?.ended !== undefined || shut.has(leaving.ref.signInId))}
        lost={leaving === undefined ? 0 : onlyHere(written, leaving.ref.signInId)}
        undone={undone}
        onCancel={() => {
          setLeaving(undefined);
        }}
        onRemove={() => {
          if (leaving !== undefined) void remove(leaving);
        }}
      />
    </Screen>
  );
}

function RemoveDialog({
  addresses,
  isClosed,
  lost,
  undone,
  onCancel,
  onRemove,
}: {
  readonly addresses: string | undefined;
  readonly isClosed: boolean;
  /** Messages that would be gone with it. */
  readonly lost: number;
  /** Messages with something done to them that would be lost with it. */
  readonly undone: number;
  readonly onCancel: () => void;
  readonly onRemove: () => void;
}) {
  const { t, format } = useStrings();
  const { colors } = useTheme();
  return (
    <Dialog open={addresses !== undefined} onClose={onCancel} from="bottom">
      <View style={[styles.question, { backgroundColor: colors.sunk }]}>
        <Text accessibilityRole="header" size="title" weight="bold" color="strong">
          {t("phone.removeTitle")}
        </Text>
        <Text color="muted">{format("phone.removeBody", addresses ?? "")}</Text>
        {isClosed && lost === 0 && <Text color="danger">{t("phone.out.maybeLostWithAccount")}</Text>}
        {lost > 0 && <Text color="danger">{format("phone.out.lostWithAccount", lost)}</Text>}
        {undone > 0 && <Text color="danger">{format("phone.waitingLost", undone)}</Text>}
        <View style={styles.answers}>
          <Button label={t("phone.remove")} onPress={onRemove} />
          <Button outlined label={t("phone.cancel")} onPress={onCancel} />
        </View>
      </View>
    </Dialog>
  );
}

const styles = StyleSheet.create({
  result: { marginBottom: 12 },
  row: { flexDirection: "row", alignItems: "center" },
  account: { flex: 1, flexDirection: "row", alignItems: "center", gap: 14, minHeight: 72, paddingLeft: 18, paddingVertical: 10 },
  fill: { flex: 1, minWidth: 0 },
  remove: { minHeight: 48, justifyContent: "center", paddingHorizontal: 18 },
  add: { margin: MARGIN },
  question: { padding: 24, gap: 10 },
  answers: { gap: 12, marginTop: 14 },
});
