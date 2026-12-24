import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { Account } from "../state/accounts";
import { MARGIN, TOUCH } from "../theme/tokens";
import { useTheme } from "../theme/ThemeProvider";
import { Avatar } from "../ui/Avatar";
import { CompanyLogo } from "../ui/CompanyLogo";
import { IconButton } from "../ui/IconButton";
import { Text } from "../ui/Text";

export interface SearchBarProps {
  readonly account: Account;
  /** Every inbox together: no company's logo stands for the screen. */
  readonly ownName: string;
  readonly together: boolean;
  readonly onMenu: () => void;
  readonly onSearch: () => void;
  readonly onAccounts: () => void;
}

/** Menu, search and account in one bar, where Gmail has them. */
export function SearchBar({ account, ownName, together, onMenu, onSearch, onAccounts }: SearchBarProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const name = together ? t("phone.allInboxes") : account.name;
  return (
    <View style={[styles.bar, { backgroundColor: colors.field }]}>
      <IconButton icon="menu" label={t("phone.openMenu")} onPress={onMenu} />
      <Pressable
        accessibilityRole="search"
        accessibilityLabel={t("phone.search")}
        onPress={onSearch}
        style={styles.search}
      >
        <Text color="muted" lines={1}>
          {t("phone.search")}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={format("phone.currentAccount", name)}
        onPress={onAccounts}
        style={styles.account}
      >
        {together ? (
          <Avatar name={ownName} size={36} own />
        ) : (
          <CompanyLogo account={account} size={36} />
        )}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 52,
    borderRadius: 26,
    marginHorizontal: MARGIN,
    marginTop: 6,
    marginBottom: 4,
    paddingLeft: 2,
    paddingRight: 4,
  },
  search: { flex: 1, minHeight: TOUCH, justifyContent: "center", paddingLeft: 4 },
  account: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
});
