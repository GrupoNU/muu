import { useEffect, useState, type ReactNode } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";

import { labelColor } from "@muu/core/mail/labelPalette";
import { hasKeyword } from "@muu/core/mail/labels";
import type { Mailbox } from "@muu/core/mail/types";

import { useStrings } from "../i18n/useStrings";
import { isRowUnread } from "../state/rows";
import { byRole, sameView, type View as MailView } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { BottomVeil } from "../ui/BottomVeil";
import { CompanyLogo } from "../ui/CompanyLogo";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";
import { useActiveAccount, useMail } from "./MailProvider";

const WIDTH = 324;

export interface MenuDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onView: (view: MailView) => void;
  readonly onScheduled: () => void;
  readonly onSettings: () => void;
}

/**
 * The side menu: folders and labels of the current account.
 *
 * A system modal, so that a screen reader stays inside it and the back
 * gesture closes it, on both platforms, without any code of ours deciding it.
 */
export function MenuDrawer({ open, onClose, onView, onScheduled, onSettings }: MenuDrawerProps) {
  const { colors } = useTheme();
  const { t } = useStrings();
  const reducedMotion = useReducedMotion();
  const [mounted, setMounted] = useState(open);
  const progress = useSharedValue(0);

  if (open && !mounted) setMounted(true);

  useEffect(() => {
    if (!mounted) return;
    progress.set(
      withTiming(open ? 1 : 0, { duration: reducedMotion ? 0 : 220 }, (finished) => {
        if (finished === true && !open) scheduleOnRN(setMounted, false);
      }),
    );
  }, [open, mounted, progress, reducedMotion]);

  const panel = useAnimatedStyle(() => ({
    transform: [{ translateX: (progress.get() - 1) * WIDTH }],
  }));
  const scrim = useAnimatedStyle(() => ({ opacity: progress.get() }));

  return (
    <Modal
      visible={mounted}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={["portrait", "landscape"]}
      onRequestClose={onClose}
    >
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }, scrim]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("phone.closeMenu")}
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
      </Animated.View>
      <Animated.View
        accessibilityViewIsModal
        style={[styles.panel, { backgroundColor: colors.background }, panel]}
      >
        <MenuContent onView={onView} onScheduled={onScheduled} onSettings={onSettings} />
        <BottomVeil />
      </Animated.View>
    </Modal>
  );
}

function MenuContent({
  onView,
  onScheduled,
  onSettings,
}: Pick<MenuDrawerProps, "onView" | "onScheduled" | "onSettings">) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const insets = useSafeAreaInsets();
  const account = useActiveAccount();
  const state = useMail((current) => current);
  if (account === undefined) return null;
  const mail = state.mail[account.key];
  const mailboxes = mail?.mailboxes ?? [];

  const inboxUnread = (list: readonly Mailbox[] | undefined): number =>
    byRole(list ?? [], "inbox")?.unreadThreads ?? 0;
  const everyUnread = Object.values(state.mail).reduce(
    (sum, { mailboxes: list }) => sum + inboxUnread(list),
    0,
  );
  const snoozed = mailboxes.find(
    (mailbox) => mailbox.role === null && mailbox.name === mail?.snoozeMailboxName,
  );
  const drafts = byRole(mailboxes, "drafts");
  const own = mailboxes.filter((mailbox) => mailbox.role === null && mailbox !== snoozed);

  const item = (
    icon: IconName,
    title: string,
    view: MailView,
    count = 0,
    countLabel = format("phone.unread", count),
  ): ReactNode => (
    <Item
      key={title}
      icon={icon}
      title={title}
      current={sameView(view, state.view)}
      count={count}
      countLabel={countLabel}
      onPress={() => {
        onView(view);
      }}
    />
  );
  const folder = (icon: IconName, title: string, mailbox: Mailbox | undefined, count?: number, label?: string): ReactNode =>
    mailbox === undefined
      ? null
      : item(icon, title, { kind: "mailbox", mailboxId: mailbox.id }, count, label);
  const line = <View style={[styles.line, { backgroundColor: colors.line }]} />;

  return (
    <ScrollView
      contentContainerStyle={{ paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 }}
    >
      <View accessible style={styles.account}>
        <CompanyLogo account={account} size={40} />
        <View style={styles.fill}>
          <Text weight="bold" color="strong" lines={1} style={styles.company}>
            {account.name}
          </Text>
          <Text size="note" color="muted" lines={1}>
            {account.address}
          </Text>
        </View>
      </View>
      {state.accounts.length > 1 && (
        <>
          {item("stacked_email", t("phone.allInboxes"), { kind: "allInboxes" }, everyUnread)}
          {line}
        </>
      )}
      {item("inbox", t("mailbox.inbox"), { kind: "inbox" }, inboxUnread(mailboxes))}
      {item("star", t("mailbox.flagged"), { kind: "starred" })}
      {folder("schedule", t("snooze.mailboxName"), snoozed, snoozed?.totalThreads, format("list.threadSize", snoozed?.totalThreads ?? 0))}
      {folder("send", t("mailbox.sent"), byRole(mailboxes, "sent"))}
      <Item icon="schedule_send" title={t("schedule.viewName")} count={mail?.scheduled ?? 0} onPress={onScheduled} />
      {folder("draft", t("mailbox.drafts"), drafts, drafts?.totalEmails, format("phone.drafts", drafts?.totalEmails ?? 0))}
      {item("all_inbox", t("phone.allMail"), { kind: "allMail" })}
      {folder("report", t("mailbox.junk"), byRole(mailboxes, "junk"))}
      {folder("delete", t("mailbox.trash"), byRole(mailboxes, "trash"))}
      {(mail?.labels.length ?? 0) > 0 && (
        <>
          <Heading title={t("label.plural")} />
          {mail?.labels.map((label) => {
            const view: MailView = { kind: "label", keyword: label.keyword };
            const count = state.list.rows.filter(
              (row) =>
                row.account === account.key &&
                isRowUnread(row) &&
                row.messages.some((email) => hasKeyword(email.keywords, label.keyword)),
            ).length;
            const color = labelColor(`${label.colorId.replace("-bold", "")}-bold`);
            return (
              <Item
                key={label.keyword}
                dot={color.light}
                title={label.name}
                current={sameView(view, state.view)}
                count={count}
                countLabel={format("phone.unread", count)}
                onPress={() => {
                  onView(view);
                }}
              />
            );
          })}
        </>
      )}
      {own.length > 0 && (
        <>
          <Heading title={t("phone.folders")} />
          {own.map((mailbox) => folder("folder", mailbox.name, mailbox, mailbox.unreadThreads))}
        </>
      )}
      {line}
      <Item icon="settings" title={t("phone.settings")} onPress={onSettings} />
    </ScrollView>
  );
}

function Heading({ title }: { readonly title: string }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.heading, { borderTopColor: colors.line }]}>
      <Text accessibilityRole="header" size="section" weight="medium" color="muted">
        {title}
      </Text>
    </View>
  );
}

interface ItemProps {
  readonly icon?: IconName;
  /** A label's colour, in the icon's place. */
  readonly dot?: string;
  readonly title: string;
  readonly current?: boolean;
  readonly count?: number;
  readonly countLabel?: string;
  readonly onPress: () => void;
}

function Item({ icon, dot, title, current = false, count = 0, countLabel, onPress }: ItemProps) {
  const { colors } = useTheme();
  const shown = icon === "inbox" && current ? "inbox_fill" : icon;
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={count > 0 ? `${title}, ${countLabel ?? count}` : title}
      accessibilityState={{ selected: current }}
      android_ripple={{ color: colors.line }}
      onPress={onPress}
      style={[styles.item, current && { backgroundColor: colors.pill }]}
    >
      {shown !== undefined && <Icon name={shown} size={22} color={current ? "strong" : "text"} />}
      {dot !== undefined && <View style={[styles.dot, { backgroundColor: dot }]} />}
      <Text
        size="subject"
        weight={current ? "bold" : "medium"}
        color={current ? "strong" : "text"}
        lines={1}
        style={styles.fill}
      >
        {title}
      </Text>
      {count > 0 && (
        <Text size="note" weight={current ? "bold" : "regular"} color={current ? "strong" : "muted"}>
          {count}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  panel: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: WIDTH,
    maxWidth: "88%",
    borderTopRightRadius: 24,
    borderBottomRightRadius: 24,
    overflow: "hidden",
  },
  fill: { flex: 1, minWidth: 0 },
  account: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingBottom: 14 },
  company: { fontSize: 17 },
  item: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: 18,
    paddingLeft: 16,
    paddingRight: 20,
    paddingVertical: 6,
    marginRight: 12,
    borderTopRightRadius: 24,
    borderBottomRightRadius: 24,
    overflow: "hidden",
  },
  dot: { width: 14, height: 14, borderRadius: 4, marginHorizontal: 4 },
  heading: { borderTopWidth: 1, marginTop: 4, paddingTop: 10, paddingBottom: 4, paddingHorizontal: 16 },
  line: { height: 1, marginVertical: 4 },
});
