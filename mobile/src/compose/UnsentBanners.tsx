import type { UnsentMessage } from "@muu/core/mail/unsent";
import { useRouter } from "expo-router";
import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useMail, useMailStore, usePhoneSettings, usePhoneSettingsStore } from "../mail/MailProvider";
import type { AccountKey } from "../state/accounts";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import { Text } from "../ui/Text";

const MOST = 3;
const MOST_PEOPLE = 3;
const WORDS = { failed: "unsent.failed", undecided: "unsent.undecided", retrying: "unsent.retrying" } as const;

interface Told {
  readonly account: AccountKey;
  readonly name: string;
  readonly message: UnsentMessage;
}

/**
 * Next to what this phone did not send yet: what a server did not. The message is
 * in Sent, where it looks like one that left. One that is being tried again goes
 * away by itself. The others stay until the person says that they saw it.
 */
export function UnsentBanners() {
  const { t, format } = useStrings();
  const store = useMailStore();
  const router = useRouter();
  const settings = usePhoneSettingsStore();
  const { unsentSeen } = usePhoneSettings();
  const { accounts, active, mail, view } = useMail((state) => state);
  const together = view.kind === "allInboxes";
  const all = accounts
    .filter(({ key }) => together || key === active)
    .flatMap(({ key, name }) => (mail[key]?.unsent ?? []).map((message): Told => ({ account: key, name, message })));
  const nameOf = ({ account, message }: Told): string => `${account}/${message.id}`;
  const told = all.filter((one) => one.message.kind === "retrying" || !unsentSeen.includes(nameOf(one)));

  const dismiss = (one: Told): void => {
    // Of the earlier ones of this account, only what its server still tells.
    const still = new Set(all.map(nameOf));
    settings.change({ unsentSeen: [...unsentSeen.filter((name) => still.has(name) || !name.startsWith(`${one.account}/`)), nameOf(one)] });
  };
  return (
    <>
      {told.slice(0, MOST).map((one) => {
        const { message, account, name } = one;
        const more = message.recipients.length - MOST_PEOPLE;
        const people = message.recipients.slice(0, MOST_PEOPLE).join(", ") + (more > 0 ? ` +${more}` : "");
        const words = format(WORDS[message.kind], message.subject || t("list.noSubject"), people);
        return (
          <UnsentBanner
            key={nameOf(one)}
            retrying={message.kind === "retrying"}
            words={together ? `${name}: ${words}` : words}
            onOpen={
              message.kind !== "undecided"
                ? undefined
                : () => {
                    if (account !== active) void store.switchAccount(account);
                    router.push("/scheduled");
                  }
            }
            onDismiss={() => { dismiss(one); }}
          />
        );
      })}
      {told.length > MOST && (
        <Text size="small" color="muted" style={styles.more}>
          {format("unsent.more", told.length - MOST)}
        </Text>
      )}
    </>
  );
}

/** Something that did not go well, there until the person says that they saw it. */
export function UnsentBanner({
  retrying,
  words,
  onOpen,
  onDismiss,
}: {
  readonly retrying: boolean;
  readonly words: string;
  readonly onOpen: (() => void) | undefined;
  readonly onDismiss: () => void;
}) {
  const { colors } = useTheme();
  const { t } = useStrings();
  return (
    <View accessibilityLiveRegion="polite" style={styles.banner}>
      <View style={[styles.circle, { backgroundColor: colors.container }]}>
        <Icon name={retrying ? "hourglass_top" : "error"} size={22} color="onContainer" />
      </View>
      <View style={styles.words}>
        <Text size="small">{words}</Text>
        {!retrying && (
          <View style={styles.actions}>
            {onOpen !== undefined && <Link label={t("schedule.viewName")} onPress={onOpen} />}
            <Link label={t("unsent.dismiss")} spoken={`${t("unsent.dismiss")}: ${words}`} onPress={onDismiss} />
          </View>
        )}
      </View>
    </View>
  );
}

function Link({ label, spoken = label, onPress }: { readonly label: string; readonly spoken?: string; readonly onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={spoken} onPress={onPress} style={styles.link}>
      <Text size="subject" weight="semibold" color="link">
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  banner: { flexDirection: "row", gap: 14, marginHorizontal: MARGIN, marginTop: 8, minHeight: 60 },
  circle: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0 },
  actions: { flexDirection: "row", gap: 24 },
  link: { minHeight: 48, minWidth: 48, justifyContent: "center" },
  more: { marginHorizontal: MARGIN, paddingLeft: 54, paddingBottom: 6 },
});
