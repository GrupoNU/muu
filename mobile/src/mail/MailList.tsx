import { FlashList } from "@shopify/flash-list";
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { ActivityIndicator, RefreshControl, StyleSheet, View, type ScrollViewProps } from "react-native";

import { mark } from "../build/mark";
import { useStrings } from "../i18n/useStrings";
import { useCursorInSight } from "../keyboard/cursor";
import { swipeOf } from "../settings/phoneSettings";
import { markKey, snoozedFolder, type MailStore } from "../state/mailStore";
import type { Row } from "../state/rows";
import { mailboxOf } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { useMail, useMailStore, usePhoneSettings } from "./MailProvider";
import { kindOfRow, MailRow } from "./MailRow";
import { Empty, InboxZero } from "./notices";
import type { Triage } from "./useTriage";
import { formatWake, rememberedVerbs, verbOfSwipe, type RowVerb } from "./verbs";

export interface MailListProps {
  readonly header: ReactElement;
  /** Room for the compose button, so that it never covers the last row. */
  readonly bottomSpace: number;
  /** Must be stable between renders, or every row draws again. */
  readonly onOpen: (row: Row) => void;
  /** Stable too. */
  readonly onVerb: Triage["run"];
  /** These are the results of a search: what goes in their place, and after the last one. Without it, the list under it. */
  readonly search?: { readonly empty: ReactElement; readonly foot: ReactElement | null } | undefined;
}

/**
 * What is being read stays where it is when mail arrives above it. At the top, what
 * arrives is seen, and so is the first row when somebody undoes what they did to it.
 */
const STAY = { autoscrollToTopThreshold: 24 } as const;

const keyOf = (row: Row): string => row.key;

export function MailList({ header, bottomSpace, onOpen, onVerb, search }: MailListProps) {
  const { colors } = useTheme();
  const strings = useStrings();
  const { t } = strings;
  const store = useMailStore();
  // Under a search it goes on as it was, and draws nothing again.
  const { list, view, accounts, mail, selection, marks } = useMail((state) => (search === undefined ? (state.behind ?? state) : state));
  const selecting = selection.size > 0;
  const { cursor, place } = useCursorInSight(list.rows);

  const scrolling = useScrolling(store);

  // The handlers never change, so that a row redraws only when its own mail does.
  const handleSelect = useCallback(
    (row: Row) => {
      store.toggleSelected(row.key);
    },
    [store],
  );
  const handleAction = useCallback(
    (verb: RowVerb, row: Row) => {
      onVerb(verb, [row]);
    },
    [onVerb],
  );
  const settings = usePhoneSettings();
  // Choosing a row draws the list again, and what can be done to the others is the
  // same. It depends on the folder on the screen and on what each account has.
  const offers = useMemo(() => rememberedVerbs(store, view, mail), [store, view, mail]);

  const renderItem = useCallback(
    ({ item }: { item: Row }) => {
      const account = accounts.find((candidate) => candidate.key === item.account);
      const folder = mail[item.account];
      if (account === undefined || folder === undefined) return null;
      const verbs = offers(item);
      const shown = mailboxOf(view, folder.mailboxes);
      const right = verbOfSwipe(swipeOf(settings, "right"), verbs);
      const left = verbOfSwipe(swipeOf(settings, "left"), verbs);
      // From Trash it asks first, and a list of no folder keeps what is archived.
      const leaves = (verb: RowVerb | undefined): boolean =>
        verb === "delete" ? shown?.role !== "trash" : shown !== undefined && (verb === "archive" || (verb === "mute" && shown.role === "inbox"));
      const asleep = shown !== undefined && shown === snoozedFolder(folder);
      const hours = asleep ? item.messages.flatMap(({ id }) => folder.snoozes[id] ?? []).sort() : [];
      return (
        <MailRow
          row={item}
          account={account}
          mark={marks[markKey(item.account, item.latest.id)]}
          showAccount={view.kind === "allInboxes" || (view.kind === "search" && view.everyAccount)}
          labels={folder.labels}
          role={shown?.role}
          selected={selection.has(item.key)}
          selecting={selecting}
          isCurrent={item.key === cursor}
          verbs={verbs.join()}
          right={right}
          left={left}
          rightLeaves={leaves(right)}
          leftLeaves={leaves(left)}
          density={settings.density}
          muted={folder.muted.includes(item.threadId)}
          wakes={hours[0] === undefined ? undefined : formatWake(hours[0], strings.region)}
          strings={strings}
          onOpen={onOpen}
          onSelect={handleSelect}
          onAction={handleAction}
        />
      );
    },
    [accounts, mail, view, marks, selection, selecting, cursor, strings, onOpen, handleSelect, handleAction, offers, settings],
  );

  if (list.status !== "ready" || list.rows.length === 0) {
    const inbox = view.kind === "inbox" || view.kind === "allInboxes";
    return (
      <View style={styles.fill}>
        {header}
        <View style={styles.centre}>
          {list.status === "loading" ? (
            <ActivityIndicator accessibilityLabel={t("list.loading")} color={colors.accent} />
          ) : search !== undefined ? (
            search.empty
          ) : list.status === "failed" ? (
            <Empty title={t("list.loadFailed")}>
              <Button label={t("phone.tryAgain")} onPress={() => void store.refresh()} />
            </Empty>
          ) : inbox ? (
            <InboxZero />
          ) : (
            <Empty title={t("list.empty")} body={t("list.emptyBody")} />
          )}
        </View>
      </View>
    );
  }

  return (
    <FlashList
      ref={place}
      testID="mail-list"
      accessibilityLabel={t("list.label")}
      data={list.rows}
      extraData={renderItem}
      keyExtractor={keyOf}
      getItemType={kindOfRow}
      renderItem={renderItem}
      onLoad={() => {
        mark(search === undefined ? "list" : "found");
      }}
      ListHeaderComponent={header}
      ListFooterComponent={
        list.more ? (
          <View style={styles.more}>
            <ActivityIndicator accessibilityLabel={t("phone.loadingMore")} color={colors.muted} />
          </View>
        ) : (
          (search?.foot ?? null)
        )
      }
      contentContainerStyle={{ paddingBottom: bottomSpace }}
      maintainVisibleContentPosition={STAY}
      {...scrolling}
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

/** After the finger leaves, the list may go on by itself, and that is told a moment later. */
const SETTLE_MS = 250;

/** While the list moves, nothing competes with it for the phone (docs/specs/L2-mobile-store.md §10.1). */
function useScrolling(store: MailStore): Pick<ScrollViewProps, "onScrollBeginDrag" | "onScrollEndDrag" | "onMomentumScrollBegin" | "onMomentumScrollEnd"> {
  const [handlers] = useState(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const begin = (): void => {
      clearTimeout(timer);
      store.setScrolling(true);
    };
    const end = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        store.setScrolling(false);
      }, SETTLE_MS);
    };
    const leave = (): void => {
      clearTimeout(timer);
      store.setScrolling(false);
    };
    return { on: { onScrollBeginDrag: begin, onScrollEndDrag: end, onMomentumScrollBegin: begin, onMomentumScrollEnd: end }, leave };
  });
  // Off the screen, nobody says that it ended.
  useEffect(() => handlers.leave, [handlers]);
  return handlers.on;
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
