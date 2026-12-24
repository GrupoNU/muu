import { formatBytes, formatFullDate } from "@muu/core/mail/format";
import { formatAddress, recipientSummary } from "@muu/core/mail/recipientSummary";
import { isFromSelf, senderLabel } from "@muu/core/mail/threading";
import type { Email, EmailAddress } from "@muu/core/mail/types";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { FileIcon } from "../mail/MailRow";
import type { Account } from "../state/accounts";
import { rowDate } from "../state/rows";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Avatar } from "../ui/Avatar";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import { MORE_ICON } from "../ui/ScreenHeader";
import { Text } from "../ui/Text";
import { paragraphs, plainBody } from "./plainText";

export interface MessageViewProps {
  readonly email: Email;
  readonly account: Account;
  readonly ownName: string;
  readonly expanded: boolean;
  /** The last message cannot be folded: it is what the person came for. */
  readonly last: boolean;
  readonly onToggle: () => void;
  readonly onReply: () => void;
  readonly onMore: () => void;
  readonly onAttachment: () => void;
}

export function MessageView(props: MessageViewProps) {
  const { email, account, ownName, expanded } = props;
  const { t } = useStrings();
  const own = isFromSelf(email, account.ownAddresses);
  const sender = senderLabel(email) ?? t("list.unknownSender");
  const names = { shown: own ? t("phone.meAlone") : sender, avatar: own ? ownName : sender };
  return expanded ? <OpenMessage {...props} names={names} /> : <FoldedMessage {...props} names={names} />;
}

interface Names {
  readonly names: { readonly shown: string; readonly avatar: string };
}

function FoldedMessage({ email, names, onToggle }: MessageViewProps & Names) {
  const { colors } = useTheme();
  const { t, region } = useStrings();
  const date = rowDate(email.receivedAt, region, new Date(), t("phone.yesterday"));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[names.shown, email.preview, date].join(", ")}
      accessibilityHint={t("phone.expandMessage")}
      accessibilityState={{ expanded: false }}
      android_ripple={{ color: colors.line }}
      onPress={onToggle}
      style={[styles.folded, { borderTopColor: colors.line }]}
    >
      <Avatar name={names.avatar} />
      <View style={styles.fill}>
        <View style={styles.line}>
          <Text size="message" weight="medium" lines={1} style={styles.fill}>
            {names.shown}
          </Text>
          <Text size="time" color="muted">
            {date}
          </Text>
        </View>
        <Text size="note" color="muted" lines={1}>
          {email.preview}
        </Text>
      </View>
    </Pressable>
  );
}

function OpenMessage({
  email,
  account,
  names,
  last,
  onToggle,
  onReply,
  onMore,
  onAttachment,
}: MessageViewProps & Names) {
  const { colors, largeText } = useTheme();
  const { t, region } = useStrings();
  const [details, setDetails] = useState(false);
  const [quoted, setQuoted] = useState(false);
  const date = rowDate(email.receivedAt, region, new Date(), t("phone.yesterday"));
  const to = recipientSummary(email, account.ownAddresses, t("reader.me")) ?? t("list.noRecipients");
  const summary = `${t("reader.toPhrase")} ${to}`;
  const body = plainBody(email);
  const files = email.attachments ?? [];

  return (
    <View style={[styles.open, { borderTopColor: colors.line }]}>
      <View style={styles.head}>
        <Pressable
          disabled={last}
          accessibilityRole={last ? "header" : "button"}
          accessibilityLabel={`${names.shown}, ${date}`}
          accessibilityHint={last ? undefined : t("phone.collapseMessage")}
          accessibilityState={last ? {} : { expanded: true }}
          onPress={onToggle}
          style={styles.who}
        >
          <Avatar name={names.avatar} />
        </Pressable>
        <View style={styles.fill}>
          <View style={styles.name}>
            <Text weight="semibold" color="strong" lines={1} style={styles.shrink}>
              {names.shown}
            </Text>
            {!largeText && (
              <Text size="section" color="muted">
                {date}
              </Text>
            )}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={summary}
            accessibilityHint={t(details ? "reader.hideDetails" : "reader.showDetails")}
            accessibilityState={{ expanded: details }}
            hitSlop={{ top: 6, bottom: 16 }}
            onPress={() => {
              setDetails(!details);
            }}
            style={styles.summary}
          >
            <Text size="note" color="muted" lines={1} style={styles.shrink}>
              {largeText ? `${date} · ${summary}` : summary}
            </Text>
            <Icon name="keyboard_arrow_down" size={18} color="muted" />
          </Pressable>
        </View>
        {!account.readOnly && <IconButton icon="reply" label={t("action.reply")} onPress={onReply} />}
        <IconButton icon={MORE_ICON} label={t("action.more")} onPress={onMore} />
      </View>

      {details && (
        <View style={[styles.details, { backgroundColor: colors.field }]}>
          <Detail label={t("reader.from")} people={email.from} />
          <Detail label={t("reader.to")} people={email.to} />
          <Detail label={t("reader.cc")} people={email.cc} />
          <DetailLine label={t("reader.date")}>{formatFullDate(email.receivedAt, region)}</DetailLine>
        </View>
      )}

      <View style={styles.body}>
        {email.bodyValues === undefined ? (
          <ActivityIndicator accessibilityLabel={t("reader.loading")} color={colors.muted} />
        ) : body.htmlOnly ? (
          <>
            <Text size="message">{email.preview}</Text>
            <Text size="note" color="muted">
              {t("phone.htmlLater")}
            </Text>
          </>
        ) : body.text === "" ? (
          <Text color="muted">{t("reader.emptyBody")}</Text>
        ) : (
          <Paragraphs text={body.text} />
        )}
        {body.quoted !== undefined && (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(quoted ? "reader.hideTrimmed" : "reader.showTrimmed")}
              accessibilityState={{ expanded: quoted }}
              hitSlop={12}
              onPress={() => {
                setQuoted(!quoted);
              }}
              style={[styles.dots, { backgroundColor: colors.field }]}
            >
              <Icon name="more_horiz" size={22} />
            </Pressable>
            {quoted && <Paragraphs text={body.quoted} muted />}
          </>
        )}
      </View>

      {files.length > 0 && (
        <View style={styles.files}>
          {files.map((file, index) => (
            <Pressable
              key={file.blobId ?? index}
              accessibilityRole="button"
              accessibilityLabel={`${file.name ?? ""}, ${formatBytes(file.size, region)}`}
              android_ripple={{ color: colors.line }}
              onPress={onAttachment}
              style={[styles.file, { borderColor: colors.outline }]}
            >
              <View style={[styles.picture, { backgroundColor: colors.field }]}>
                <FileIcon type={file.type} size={40} />
              </View>
              <View style={styles.caption}>
                <FileIcon type={file.type} size={19} />
                <View style={styles.fill}>
                  <Text size="note" color="strong" lines={1}>
                    {file.name}
                  </Text>
                  <Text size="time" color="muted" style={styles.bytes}>
                    {formatBytes(file.size, region)}
                  </Text>
                </View>
              </View>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

/** Selectable, so that a phone number or an address can be copied. */
function Paragraphs({ text, muted = false }: { readonly text: string; readonly muted?: boolean }) {
  return paragraphs(text).map((paragraph, index) => (
    <Text key={index} selectable size="message" color={muted ? "muted" : "text"}>
      {paragraph}
    </Text>
  ));
}

function Detail({
  label,
  people,
}: {
  readonly label: string;
  readonly people: readonly EmailAddress[] | null | undefined;
}) {
  if (people === null || people === undefined || people.length === 0) return null;
  return <DetailLine label={label}>{people.map(formatAddress).join(", ")}</DetailLine>;
}

function DetailLine({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <Text size="note" selectable>
      <Text size="note" color="muted">
        {`${label}  `}
      </Text>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  line: { flexDirection: "row", alignItems: "center", gap: 8 },
  folded: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 60,
    paddingHorizontal: MARGIN,
    paddingVertical: 8,
    borderTopWidth: 1,
  },
  open: { borderTopWidth: 1, paddingBottom: 16 },
  head: { flexDirection: "row", gap: 0, paddingTop: 12, paddingBottom: 10, paddingRight: 4 },
  who: { paddingLeft: MARGIN, paddingRight: 12 },
  name: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  summary: { flexDirection: "row", alignItems: "center" },
  details: { marginHorizontal: MARGIN, marginBottom: 14, padding: 14, borderRadius: 14, gap: 4 },
  body: { paddingHorizontal: MARGIN, gap: 12 },
  dots: {
    width: 44,
    height: 26,
    borderRadius: 13,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  files: { flexDirection: "row", flexWrap: "wrap", gap: 12, paddingHorizontal: MARGIN, paddingTop: 18 },
  file: { flexGrow: 1, flexBasis: "45%", maxWidth: 260, borderWidth: 1, borderRadius: 14, overflow: "hidden" },
  picture: { height: 92, alignItems: "center", justifyContent: "center" },
  caption: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 9, paddingHorizontal: 10 },
  bytes: { lineHeight: 16 },
});
