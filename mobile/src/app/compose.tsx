import { forwardSubject, replyRecipients, replySubject } from "@muu/core/mail/quoting";
import { fetchMessageDetail } from "@muu/core/mail/api";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { Banner } from "../mail/notices";
import { useActiveAccount, useMailStore } from "../mail/MailProvider";
import type { AccountKey } from "../state/accounts";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Avatar } from "../ui/Avatar";
import { CompanyLogo } from "../ui/CompanyLogo";
import { Icon } from "../ui/Icon";
import { ScreenHeader } from "../ui/ScreenHeader";
import { Text } from "../ui/Text";

/**
 * A shell with the approved shape. Nothing typed here is sent or saved, and
 * the screen says so first: composing is epic M9.
 */
export default function ComposeScreen() {
  const params = useLocalSearchParams<{ account?: string; email?: string; intent?: string }>();
  const { colors } = useTheme();
  const { t } = useStrings();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const store = useMailStore();
  const active = useActiveAccount();
  const account = store.account(params.account as AccountKey | undefined) ?? active;
  const [people, setPeople] = useState<readonly string[]>([]);
  const [subject, setSubject] = useState("");

  const { email: emailId, intent } = params;
  useEffect(() => {
    const client = account === undefined ? undefined : store.client(account.key);
    if (account === undefined || client === undefined || emailId === undefined) return;
    fetchMessageDetail(client, account.ref.accountId, emailId).then(
      ({ email }) => {
        if (email === undefined) return;
        if (intent === "forward") {
          setSubject(forwardSubject(email.subject));
          return;
        }
        const { to, cc } = replyRecipients(email, account.address, intent === "replyAll");
        setPeople([...to, ...cc].map((chip) => chip.name ?? chip.email));
        setSubject(replySubject(email.subject));
      },
      () => {
        // It stays an empty message.
      },
    );
  }, [store, account, emailId, intent]);

  const input = { color: colors.strong, fontSize: 15.5 };
  return (
    <KeyboardAvoidingView
      behavior="padding"
      style={[
        styles.fill,
        { backgroundColor: colors.background },
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      <ScreenHeader
        close
        title={t("phone.compose")}
        onBack={() => {
          router.back();
        }}
      >
        <View
          accessible
          accessibilityRole="button"
          accessibilityState={{ disabled: true }}
          accessibilityLabel={t("phone.send")}
          style={styles.send}
        >
          <Icon name="send_fill" color="link" />
        </View>
      </ScreenHeader>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
      >
        <View style={styles.banner}>
          <Banner icon="edit" title={t("phone.sample")} body={t("phone.composeSample")} />
        </View>
        <Field label={t("phone.composeFrom")}>
          {account !== undefined && (
            <>
              <CompanyLogo account={account} size={22} />
              <Text size="message" color="strong" lines={1} style={styles.fill}>
                {account.address}
              </Text>
            </>
          )}
        </Field>
        <Field label={t("phone.composeTo")}>
          {people.map((name) => (
            <View key={name} style={[styles.person, { borderColor: colors.outline }]}>
              <Avatar name={name} size={26} />
              <Text size="subject" color="strong">
                {name.split(" ")[0]}
              </Text>
            </View>
          ))}
          <TextInput
            accessibilityLabel={t("phone.composeTo")}
            keyboardType="email-address"
            autoCapitalize="none"
            style={[styles.input, input]}
          />
        </Field>
        <Field>
          <TextInput
            accessibilityLabel={t("phone.composeSubject")}
            placeholder={t("phone.composeSubject")}
            placeholderTextColor={colors.muted}
            value={subject}
            onChangeText={setSubject}
            style={[styles.input, input]}
          />
        </Field>
        <TextInput
          accessibilityLabel={t("phone.composeBody")}
          placeholder={t("phone.composeBody")}
          placeholderTextColor={colors.muted}
          multiline
          textAlignVertical="top"
          style={[styles.body, input]}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Field({ label, children }: { readonly label?: string; readonly children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.field, { borderBottomColor: colors.line }]}>
      {label !== undefined && (
        <Text size="message" color="muted">
          {label}
        </Text>
      )}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  send: { width: 48, height: 48, alignItems: "center", justifyContent: "center", opacity: 0.45 },
  banner: { paddingBottom: 8 },
  field: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    minHeight: 52,
    paddingHorizontal: MARGIN,
    paddingVertical: 4,
    borderBottomWidth: 1,
  },
  person: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: 34, borderWidth: 1, borderRadius: 17, paddingLeft: 4, paddingRight: 13 },
  input: { flex: 1, minWidth: 100, minHeight: 44, padding: 0 },
  body: { minHeight: 220, padding: MARGIN, lineHeight: 24 },
});
