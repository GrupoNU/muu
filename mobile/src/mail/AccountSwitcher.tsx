import { derivePalette } from "@muu/core/branding/palette";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { AccountKey } from "../state/accounts";
import { byRole } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { INK } from "../theme/tokens";
import { CompanyLogo } from "../ui/CompanyLogo";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";
import { useMail } from "./MailProvider";

export interface AccountSwitcherProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onAccount: (key: AccountKey) => void;
  readonly onAll: () => void;
  readonly onAdd: () => void;
  readonly onManage: () => void;
}

export function AccountSwitcher({ open, onClose, onAccount, onAll, onAdd, onManage }: AccountSwitcherProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const state = useMail((current) => current);
  const together = state.view.kind === "allInboxes";
  const unreadOf = (key: AccountKey): number =>
    byRole(state.mail[key]?.mailboxes ?? [], "inbox")?.unreadThreads ?? 0;
  const everyUnread = state.accounts.reduce((sum, account) => sum + unreadOf(account.key), 0);

  return (
    <Dialog open={open} onClose={onClose} from="top">
      <View style={styles.header}>
        <IconButton icon="close" label={t("phone.close")} onPress={onClose} />
        <Text accessibilityRole="header" weight="semibold" color="strong" style={styles.title}>
          {t("phone.accounts")}
        </Text>
        <View style={styles.balance} />
      </View>
      <View style={[styles.card, { backgroundColor: colors.raised }]}>
        {state.accounts.map((account) => {
          const current = !together && account.key === state.active;
          const unread = unreadOf(account.key);
          const kind = state.trouble[account.ref.signInId]?.kind;
          const needsYou = kind !== undefined && kind !== "unreachable";
          return (
            <Pressable
              key={account.key}
              accessibilityRole="button"
              accessibilityLabel={[account.name, account.address, needsYou ? t("phone.blockedTitle") : unread > 0 ? format("phone.unread", unread) : ""]
                .filter(Boolean)
                .join(", ")}
              accessibilityState={{ selected: current }}
              android_ripple={{ color: colors.line }}
              onPress={() => {
                onAccount(account.key);
              }}
              style={[styles.account, current && { backgroundColor: colors.pill }]}
            >
              <CompanyLogo account={account} size={42} />
              <View style={styles.fill}>
                <Text weight="semibold" color="strong" lines={1}>
                  {account.name}
                </Text>
                <Text size="note" color={current ? "pillMuted" : "muted"} lines={1}>
                  {account.address}
                </Text>
              </View>
              {needsYou ? (
                <Icon name="error" color="danger" />
              ) : current ? (
                <Icon name="check" color="strong" />
              ) : (
                unread > 0 && <UnreadBadge ground={derivePalette(account.brand.primary).light.accent} count={unread} />
              )}
            </Pressable>
          );
        })}
      </View>
      {state.accounts.length > 1 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t("phone.allInboxes")}, ${format("phone.unread", everyUnread)}`}
          accessibilityState={{ selected: together }}
          android_ripple={{ color: colors.line }}
          onPress={onAll}
          style={[styles.card, styles.all, { backgroundColor: together ? colors.pill : colors.raised }]}
        >
          <View style={styles.allIcon}>
            <Icon name="stacked_email" size={23} color="onArchive" />
          </View>
          <Text weight="semibold" color="strong" lines={1} style={styles.fill}>
            {t("phone.allInboxes")}
          </Text>
          <Text size="note" weight="medium" color={together ? "pillMuted" : "muted"}>
            {format("phone.unread", everyUnread)}
          </Text>
        </Pressable>
      )}
      <View style={styles.links}>
        <LinkRow icon="person_add" onPress={onAdd}>
          {t("phone.addAccount")}
        </LinkRow>
        <LinkRow icon="manage_accounts" onPress={onManage}>
          {t("phone.manageAccounts")}
        </LinkRow>
      </View>
    </Dialog>
  );
}

/** How many wait in the other account, in that account's colour. */
function UnreadBadge({ ground, count }: { readonly ground: string; readonly count: number }) {
  return (
    <View style={[styles.badge, { backgroundColor: ground }]}>
      <Text size="note" weight="semibold" color="onArchive">
        {count}
      </Text>
    </View>
  );
}

function LinkRow({
  icon,
  onPress,
  children,
}: {
  readonly icon: IconName;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      android_ripple={{ color: colors.line }}
      onPress={onPress}
      style={styles.link}
    >
      <View style={styles.linkIcon}>
        <Icon name={icon} size={23} />
      </View>
      <Text size="message" weight="medium">
        {children}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", minHeight: 58, paddingHorizontal: 4 },
  title: { flex: 1, textAlign: "center", fontSize: 17 },
  balance: { width: 48 },
  card: { borderRadius: 22, marginHorizontal: 10, overflow: "hidden" },
  account: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 68, paddingHorizontal: 18, paddingVertical: 8 },
  fill: { flex: 1, minWidth: 0 },
  badge: { minWidth: 26, minHeight: 24, borderRadius: 12, paddingHorizontal: 8, alignItems: "center", justifyContent: "center" },
  all: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 64, marginTop: 8, paddingHorizontal: 18, paddingVertical: 8 },
  allIcon: { width: 42, height: 42, borderRadius: 12, backgroundColor: INK, alignItems: "center", justifyContent: "center" },
  links: { paddingHorizontal: 10, paddingTop: 8, paddingBottom: 10 },
  link: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 54, paddingHorizontal: 18 },
  linkIcon: { width: 42, alignItems: "center" },
});
