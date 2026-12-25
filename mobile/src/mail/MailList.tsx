import { FlashList } from "@shopify/flash-list";
import { useCallback, type ReactElement } from "react";
import { ActivityIndicator, RefreshControl, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { RowAction } from "../state/mailStore";
import type { Row } from "../state/rows";
import { canArchive, mailboxOf } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { useMail, useMailStore } from "./MailProvider";
import { MailRow } from "./MailRow";
import { Empty, InboxZero } from "./notices";
import { useAct } from "./useAct";

export interface MailListProps {
  readonly header: ReactElement;
  /** Room for the compose button, so that it never covers the last row. */
  readonly bottomSpace: number;
  /** Must be stable between renders, or every row draws again. */
  readonly onOpen: (row: Row) => void;
}

const keyOf = (row: Row): string => row.key;

export function MailList({ header, bottomSpace, onOpen }: MailListProps) {
  const { colors } = useTheme();
  const strings = useStrings();
  const { t } = strings;
  const store = useMailStore();
  const { list, view, accounts, mail, selection } = useMail((state) => state);
  const selecting = selection.size > 0;

  // The handlers never change, so that a row redraws only when its own mail does.
  const handleSelect = useCallback(
    (row: Row) => {
      store.toggleSelected(row.key);
    },
    [store],
  );
  const act = useAct();
  const handleAction = useCallback(
    (action: RowAction, row: Row) => {
      act(action, [row]);
    },
    [act],
  );

  const renderItem = useCallback(
    ({ item }: { item: Row }) => {
      const account = accounts.find((candidate) => candidate.key === item.account);
      const folder = mail[item.account];
      if (account === undefined || folder === undefined) return null;
      return (
        <MailRow
          row={item}
          account={account}
          showAccount={view.kind === "allInboxes"}
          labels={folder.labels}
          role={mailboxOf(view, folder.mailboxes)?.role}
          selected={selection.has(item.key)}
          selecting={selecting}
          canArchive={canArchive(view, folder.mailboxes)}
          strings={strings}
          onOpen={onOpen}
          onSelect={handleSelect}
          onAction={handleAction}
        />
      );
    },
    [accounts, mail, view, selection, selecting, strings, onOpen, handleSelect, handleAction],
  );

  if (list.status !== "ready" || list.rows.length === 0) {
    const inbox = view.kind === "inbox" || view.kind === "allInboxes";
    return (
      <View style={styles.fill}>
        {header}
        <View style={styles.centre}>
          {list.status === "loading" ? (
            <ActivityIndicator accessibilityLabel={t("list.loading")} color={colors.accent} />
          ) : list.status === "failed" ? (
            <Empty title={t("list.loadFailed")}>
              <Button label={t("phone.tryAgain")} onPress={() => void store.refresh()} />
            </Empty>
          ) : inbox ? (
            <InboxZero />
          ) : view.kind === "search" ? (
            <Empty title={t("list.emptySearch")} />
          ) : (
            <Empty title={t("list.empty")} body={t("list.emptyBody")} />
          )}
        </View>
      </View>
    );
  }

  return (
    <FlashList
      testID="mail-list"
      accessibilityLabel={t("list.label")}
      data={list.rows}
      extraData={renderItem}
      keyExtractor={keyOf}
      renderItem={renderItem}
      ListHeaderComponent={header}
      ListFooterComponent={
        list.more ? (
          <View style={styles.more}>
            <ActivityIndicator accessibilityLabel={t("phone.loadingMore")} color={colors.muted} />
          </View>
        ) : null
      }
      contentContainerStyle={{ paddingBottom: bottomSpace }}
      onEndReached={() => void store.loadMore()}
      onEndReachedThreshold={1}
      refreshControl={
        <RefreshControl
          refreshing={list.refreshing}
          onRefresh={() => void store.refresh()}
          colors={[colors.accent]}
          tintColor={colors.muted}
          progressBackgroundColor={colors.raised}
        />
      }
    />
  );
}

export function SectionTitle({ children }: { readonly children: string }) {
  return (
    <Text accessibilityRole="header" size="section" weight="medium" color="muted" style={styles.section}>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  centre: { flex: 1, justifyContent: "center" },
  more: { paddingVertical: 20 },
  section: { paddingTop: 12, paddingBottom: 6, paddingHorizontal: 16 },
});
