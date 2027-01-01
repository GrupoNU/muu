import type { Label } from "@muu/core/mail/labelStore";
import { labelColor } from "@muu/core/mail/labelPalette";
import type { SearchSnippet } from "@muu/core/mail/snippet";
import type { MailboxRole } from "@muu/core/mail/types";
import type { Density } from "@muu/core/mail/prefs";
import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { Pressable, StyleSheet, View, type AccessibilityActionEvent } from "react-native";

import type { Translator } from "../i18n/useStrings";
import { fileName } from "../reader/files";
import { MarkedText } from "../search/MarkedText";
import { markedOf, plain } from "../search/marks";
import type { Account } from "../state/accounts";
import { isRowStarred, isRowUnread, rowLabels, rowText, type Row } from "../state/rows";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN, TOUCH } from "../theme/tokens";
import { Avatar } from "../ui/Avatar";
import { CompanyLogo } from "../ui/CompanyLogo";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";
import type { Colors } from "../theme/tokens";
import { SwipeRow } from "./SwipeRow";
import { swipeLabel, VERBS, type RowVerb } from "./verbs";

export interface MailRowProps {
  readonly row: Row;
  readonly account: Account;
  /** Shown with every inbox together: which account this one belongs to. */
  readonly showAccount: boolean;
  readonly labels: readonly Label[];
  /** Where the words of a search are in it. */
  readonly mark?: SearchSnippet | undefined;
  /** The folder on screen, which decides whose name the row shows. */
  readonly role: MailboxRole | null | undefined;
  readonly selected: boolean;
  /** Other rows are selected: a tap selects instead of opening. */
  readonly selecting: boolean;
  /** The keys of an external keyboard are here. */
  readonly isCurrent: boolean;
  /** What can be done to it here, joined by commas: a row draws again only when one of its properties changes. */
  readonly verbs: string;
  /** What each gesture does, and whether the row leaves with it. */
  readonly right: RowVerb | undefined;
  readonly left: RowVerb | undefined;
  readonly rightLeaves: boolean;
  readonly leftLeaves: boolean;
  /** How much it says. Large text says it all: who asked for it is not short of lines. */
  readonly density: Density;
  readonly muted: boolean;
  /** In Snoozed, when it comes back. */
  readonly wakes: string | undefined;
  readonly strings: Translator;
  readonly onOpen: (row: Row) => void;
  readonly onSelect: (row: Row) => void;
  readonly onAction: (verb: RowVerb, row: Row) => void;
}

export const MailRow = memo(function MailRow({
  row,
  account,
  showAccount,
  labels,
  mark,
  role,
  selected,
  selecting,
  isCurrent,
  verbs,
  right,
  left,
  rightLeaves,
  leftLeaves,
  density,
  muted: silent,
  wakes,
  strings,
  onOpen,
  onSelect,
  onAction,
}: MailRowProps) {
  const { colors, scheme, largeText } = useTheme();
  const { t, format, region, rowWords } = strings;
  const text = rowText(row, account, rowWords, { locale: region, now: new Date(), role });
  const found = useMemo(() => markedOf(mark), [mark]);
  const unread = isRowUnread(row);
  const starred = isRowStarred(row);
  const worn = rowLabels(row, labels);
  const withFile = row.messages.some((email) => email.hasAttachment === true);
  const file = unread && !largeText && density === "default" ? row.latest.attachments?.[0] : undefined;
  // What a search found in it is why it is here.
  const isShort = density === "compact" && !largeText && found.preview === undefined;
  const strong = { weight: unread ? "bold" : "regular", color: unread ? "strong" : "text" } as const;

  const muted = selected ? "pillMuted" : "muted";

  const spoken = [
    unread ? t("list.unread") : undefined,
    text.sender,
    text.count === undefined ? undefined : format("list.threadSize", text.count),
    text.subject,
    found.preview === undefined ? text.preview : plain(found.preview),
    wakes === undefined ? text.date : format("snooze.wakesAt", wakes),
    silent ? t("mute.badge") : undefined,
    starred ? t("list.flagged") : undefined,
    withFile ? t("list.attachment") : undefined,
    worn.length > 0 ? format("phone.labelled", worn.map((label) => label.name).join(", ")) : undefined,
    showAccount ? format("phone.inAccount", account.name) : undefined,
  ].filter((part) => part !== undefined);

  const actions = [
    ...verbs.split(",").map((verb) => ({ name: verb, label: t(VERBS[verb as RowVerb].label) })),
    { name: "select", label: t("action.selectRow") },
  ];
  // Always the same function: the star is not drawn again when another conversation comes to this view.
  const now = useRef({ row, starred, onAction });
  useLayoutEffect(() => {
    now.current = { row, starred, onAction };
  }, [row, starred, onAction]);
  const handleStar = useCallback(() => {
    now.current.onAction(now.current.starred ? "unstar" : "star", now.current.row);
  }, []);
  const onAccessibilityAction = ({ nativeEvent }: AccessibilityActionEvent): void => {
    if (nativeEvent.actionName === "select") onSelect(row);
    else onAction(nativeEvent.actionName as RowVerb, row);
  };

  return (
    <SwipeRow
      rowKey={row.key}
      right={right === undefined || selecting ? undefined : { ...VERBS[right], label: t(swipeLabel(right)), leaves: rightLeaves }}
      left={left === undefined || selecting ? undefined : { ...VERBS[left], label: t(swipeLabel(left)), leaves: leftLeaves }}
      onSwipe={(side) => {
        const verb = side === "right" ? right : left;
        if (verb !== undefined) onAction(verb, row);
      }}
    >
      <Pressable
        testID="mail-row"
        accessible
        accessibilityRole="button"
        accessibilityLabel={spoken.join(", ")}
        accessibilityHint={selecting ? undefined : t("phone.openConversation")}
        accessibilityState={{ selected }}
        accessibilityActions={actions}
        onAccessibilityAction={onAccessibilityAction}
        android_ripple={{ color: colors.line }}
        onPress={() => {
          if (selecting) onSelect(row);
          else onOpen(row);
        }}
        onLongPress={() => {
          onSelect(row);
        }}
        style={[styles.row, isShort && styles.short, selected && { backgroundColor: colors.pill }]}
      >
        {isCurrent && <View testID="mail-row-current" style={[styles.current, { backgroundColor: colors.accent }]} />}
        <Pressable
          testID="mail-row-avatar"
          // The row says and does all of this for a screen reader.
          importantForAccessibility="no"
          accessible={false}
          onPress={() => {
            onSelect(row);
          }}
          hitSlop={{ left: MARGIN, right: 7, top: 10, bottom: 24 }}
          style={styles.avatar}
        >
          <Avatar name={text.avatar} selected={selected} />
          {showAccount && !selected && (
            <View style={[styles.badge, { backgroundColor: colors.background }]}>
              <CompanyLogo account={account} size={17} />
            </View>
          )}
        </Pressable>
        <View style={styles.body}>
          <View style={styles.line}>
            <Text {...strong} lines={1} style={styles.fill}>
              {text.sender}
              {text.count !== undefined && (
                <Text size="note" color={muted}>
                  {`  ${text.count}`}
                </Text>
              )}
            </Text>
            {silent && <Icon name="notifications_off" size={16} color={muted} />}
            {withFile && file === undefined && <Icon name="attach_file" size={16} color={muted} />}
            <Text {...strong} color={unread ? "strong" : muted} size="time">
              {wakes ?? text.date}
            </Text>
          </View>
          <View style={styles.lower}>
            <View style={styles.fill}>
              <Text {...strong} size="subject" lines={largeText ? 2 : 1}>
                {found.subject === undefined ? text.subject : <MarkedText {...strong} size="subject" ground pieces={found.subject} />}
              </Text>
              {(!isShort || worn.length > 0) && <View style={styles.preview}>
                {!largeText &&
                  worn.map((label) => {
                    const chip = labelColor(label.colorId);
                    return (
                      <Text
                        key={label.keyword}
                        size="time"
                        weight="medium"
                        lines={1}
                        style={{
                          ...styles.label,
                          backgroundColor: scheme === "dark" ? chip.dark : chip.light,
                          color: scheme === "dark" ? chip.darkText : chip.lightText,
                        }}
                      >
                        {label.name}
                      </Text>
                    );
                  })}
                {!isShort && (
                  <Text size="small" color={muted} lines={1} style={styles.fill}>
                    {found.preview === undefined ? text.preview : <MarkedText size="small" color={muted} ground pieces={found.preview} />}
                  </Text>
                )}
              </View>}
              {file !== undefined && (
                <View style={[styles.file, { borderColor: colors.outline }]}>
                  <FileIcon type={file.type} size={17} />
                  <Text size="section" lines={1} style={styles.fileName}>
                    {fileName(file)}
                  </Text>
                </View>
              )}
            </View>
            <Star starred={starred} muted={muted} onPress={handleStar} />
          </View>
        </View>
      </Pressable>
    </SwipeRow>
  );
});

const Star = memo(function Star({ starred, muted, onPress }: { readonly starred: boolean; readonly muted: keyof Colors; readonly onPress: () => void }) {
  return (
    <Pressable
      testID="mail-row-star"
      // The row says and does this for a screen reader.
      importantForAccessibility="no"
      accessible={false}
      onPress={onPress}
      style={styles.star}
    >
      <Icon name={starred ? "star_fill" : "star"} color={starred ? "star" : muted} />
    </Pressable>
  );
});

/** Rows of one kind have the same parts, and the list gives the view of one to another of its kind. */
export function kindOfRow(row: Row): string {
  const withFile = row.messages.some((email) => email.hasAttachment === true);
  return !withFile ? "plain" : isRowUnread(row) && row.latest.attachments?.[0] !== undefined ? "named" : "file";
}

export function FileIcon({ type, size }: { readonly type: string; readonly size: number }) {
  const [name, color]: readonly [IconName, keyof Colors] = type.includes("pdf")
    ? ["picture_as_pdf", "danger"]
    : type.includes("sheet") || type.includes("csv")
      ? ["table_chart", "sheet"]
      : type.startsWith("image/")
        ? ["image", "image"]
        : ["draft", "muted"];
  return <Icon name={name} size={size} color={color} />;
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: 14, paddingVertical: 10, paddingLeft: MARGIN },
  current: { position: "absolute", left: 0, top: 0, bottom: 0, width: 4 },
  short: { paddingVertical: 4 },
  avatar: { marginTop: 4, alignSelf: "flex-start" },
  badge: { position: "absolute", right: -8, bottom: -7, padding: 2, borderRadius: 11 },
  body: { flex: 1, minWidth: 0 },
  fill: { flex: 1, minWidth: 0 },
  line: { flexDirection: "row", alignItems: "center", gap: 8, paddingRight: MARGIN },
  lower: { flexDirection: "row" },
  preview: { flexDirection: "row", alignItems: "center", gap: 6 },
  label: { paddingHorizontal: 7, borderRadius: 5, overflow: "hidden", lineHeight: 18, maxWidth: 120 },
  file: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 6,
    minHeight: 30,
    borderWidth: 1,
    borderRadius: 16,
    paddingLeft: 9,
    paddingRight: 12,
    marginTop: 6,
  },
  fileName: { flexShrink: 1 },
  star: {
    width: TOUCH,
    height: TOUCH,
    marginTop: -4,
    marginBottom: -8,
    alignItems: "center",
    justifyContent: "center",
  },
});
