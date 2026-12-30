import { formatFullDate } from "@muu/core/mail/format";
import { formatAddress, recipientSummary } from "@muu/core/mail/recipientSummary";
import { isFromSelf, senderLabel } from "@muu/core/mail/threading";
import { checkSender } from "@muu/core/mail/senderCheck";
import { isSuspicious, type Email, type EmailAddress, type EmailBodyPart } from "@muu/core/mail/types";
import { normalizeCid } from "@muu/core/mail/html/cid";
import { useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { Account } from "../state/accounts";
import { rowDate } from "../state/rows";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Avatar } from "../ui/Avatar";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import { MORE_ICON } from "../ui/ScreenHeader";
import { Text } from "../ui/Text";
import { Attachments } from "./Attachments";
import { Caution } from "./cautions";
import { contentOf } from "./content";
import type { PartSource } from "./files";
import { MailHtml } from "./MailHtml";
import { paragraphs } from "./plainText";
import { QuotedToggle } from "./QuotedToggle";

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
  /** Says something that cannot be seen: a file nobody opens, a link nobody follows. */
  readonly onNotice: (text: string) => void;
  readonly onSpam: () => void;
  /** The message is in the Spam folder. */
  readonly inSpam: boolean;
  /** The account asks before showing images from outside. */
  readonly askImages: boolean;
  /** Its text was asked for and did not come: "offline" when there is no way to ask, or "failed". */
  readonly missing?: "offline" | "failed" | undefined;
  readonly onRetry?: () => void;
  /** Where its parts come from. */
  readonly source: PartSource | undefined;
}

const NO_PARTS: readonly EmailBodyPart[] = [];

export function MessageView(props: MessageViewProps) {
  const { email, account, ownName, expanded } = props;
  const { t } = useStrings();
  const own = isFromSelf(email, account.ownAddresses);
  const sender = senderLabel(email) ?? t("list.unknownSender");
  const names = { shown: own ? t("phone.meAlone") : sender, avatar: own ? ownName : sender };
  return expanded ? <OpenMessage {...props} names={names} /> : <FoldedMessage {...props} names={names} />;
}

const LOGO_BYTES = 100_000;
const NOTHING_DRAWN: ReadonlySet<string> = new Set();

interface Names {
  readonly names: { readonly shown: string; readonly avatar: string };
}

function FoldedMessage({ email, names, onToggle, onMore }: MessageViewProps & Names) {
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
      onLongPress={onMore}
      accessibilityActions={[{ name: "more", label: t("phone.messageMenu") }]}
      onAccessibilityAction={onMore}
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
  onNotice,
  onSpam,
  inSpam,
  askImages,
  missing,
  onRetry,
  source: whole,
}: MessageViewProps & Names) {
  const { colors, largeText } = useTheme();
  const { t, region } = useStrings();
  const [details, setDetails] = useState(false);
  const [quoted, setQuoted] = useState(false);
  const check = useMemo(() => checkSender(email), [email]);
  const unverified = check === "unverified";
  const date = rowDate(email.receivedAt, region, new Date(), t("phone.yesterday"));
  const to = recipientSummary(email, account.ownAddresses, t("reader.me")) ?? t("list.noRecipients");
  // Whoever it says it is, this is the address it came with.
  const line = unverified ? (email.from?.[0]?.email ?? "") : `${t("reader.toPhrase")} ${to}`;
  const summary = `${t("reader.toPhrase")} ${to}`;
  const content = useMemo(() => contentOf(email), [email]);
  const body = content.plain;
  const attachments = email.attachments ?? NO_PARTS;
  const [drawn, setDrawn] = useState<ReadonlySet<string>>(NOTHING_DRAWN);
  // A picture already in the message is not a file apart, unless it came as one
  // and is more than the logo of a signature.
  const files = attachments.filter(
    ({ cid, disposition, size }) =>
      cid === null || (disposition === "attachment" && size > LOGO_BYTES) || !drawn.has(normalizeCid(cid)),
  );
  const suspicious = isSuspicious(email);
  const { blobId } = email;
  // What it brings is kept with it, and goes with it.
  const source = useMemo(() => (whole === undefined ? undefined : { ...whole, message: inSpam ? undefined : blobId }), [whole, blobId, inSpam]);

  return (
    <View style={[styles.open, { borderTopColor: colors.line }]}>
      <View style={styles.head}>
        <Pressable
          disabled={last}
          accessibilityRole={last ? "header" : "button"}
          accessibilityLabel={[names.shown, date, ...(unverified ? [t("phone.unverifiedSender")] : [])].join(", ")}
          accessibilityHint={last ? undefined : t("phone.collapseMessage")}
          accessibilityState={last ? {} : { expanded: true }}
          onPress={onToggle}
          style={styles.who}
        >
          <Avatar name={names.avatar} unknown={unverified} />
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
              {largeText ? `${date} · ${line}` : line}
            </Text>
            <Icon name="keyboard_arrow_down" size={18} color="muted" />
          </Pressable>
        </View>
        {!account.readOnly && (
          <IconButton
            icon={email.keywords?.$draft === true ? "edit" : "reply"}
            label={t(email.keywords?.$draft === true ? "phone.write.edit" : "action.reply")}
            onPress={onReply}
          />
        )}
        <IconButton icon={MORE_ICON} label={t("phone.messageMenu")} onPress={onMore} />
      </View>

      {details && (
        <View style={[styles.details, { backgroundColor: colors.field }]}>
          <Detail label={t("reader.from")} people={email.from} />
          <Detail label={t("reader.to")} people={email.to} />
          <Detail label={t("reader.cc")} people={email.cc} />
          <DetailLine label={t("reader.date")}>{formatFullDate(email.receivedAt, region)}</DetailLine>
        </View>
      )}

      {suspicious && !inSpam ? (
        <Caution title={t("reader.suspiciousBanner")} body={t("reader.suspiciousBannerBody")} />
      ) : (
        unverified && (
          <Caution
            title={t("phone.unverified")}
            body={t("phone.unverifiedBody")}
            actions={[
              {
                label: t(details ? "reader.hideDetails" : "phone.seeDetails"),
                onPress: () => {
                  setDetails(!details);
                },
              },
              ...(inSpam ? [] : [{ label: t("action.spam"), onPress: onSpam }]),
            ]}
          />
        )
      )}

      {/* Before the text: its end can be a hundred screens away. */}
      {content.truncated && (
        <Text size="note" color="muted" style={styles.cut}>
          {t("phone.cutShort")}
        </Text>
      )}
      {content.html !== undefined && (
        <MailHtml
          html={content.html}
          attachments={attachments}
          source={source}
          server={account.ref.server}
          images={inSpam || suspicious ? "never" : askImages || check !== "confirmed" ? "ask" : "show"}
          links={!inSpam}
          onNotice={onNotice}
          onDrawn={setDrawn}
          fallback={(text) => <Paragraphs text={body.text || text || (email.preview ?? "")} />}
        />
      )}
      <View style={styles.body}>
        {content.html !== undefined ? null : email.bodyValues === undefined && missing !== undefined ? (
          <NoText why={missing} onRetry={onRetry} />
        ) : email.bodyValues === undefined ? (
          <ActivityIndicator accessibilityLabel={t("reader.loading")} color={colors.muted} />
        ) : body.text === "" ? (
          <Text color="muted">{t("reader.emptyBody")}</Text>
        ) : (
          <Paragraphs text={body.text} />
        )}
        {content.html === undefined && body.quoted !== undefined && (
          <>
            <QuotedToggle
              open={quoted}
              onPress={() => {
                setQuoted(!quoted);
              }}
            />
            {quoted && <Paragraphs text={body.quoted} muted />}
          </>
        )}
      </View>

      <Attachments files={files} source={source} onNotice={onNotice} />
    </View>
  );
}

/** The message is here, and its text is not. It says so, and never that it is empty. */
function NoText({ why, onRetry }: { readonly why: "offline" | "failed"; readonly onRetry: (() => void) | undefined }) {
  const { t } = useStrings();
  return (
    <View accessibilityLiveRegion="polite" style={styles.noText}>
      <Text weight="semibold">{t(why === "offline" ? "phone.textNotHere" : "reader.loadFailed")}</Text>
      {why === "offline" && <Text color="muted">{t("phone.textNotHereBody")}</Text>}
      {onRetry !== undefined && <Button outlined label={t("phone.tryAgain")} onPress={onRetry} />}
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
  noText: { gap: 6, alignItems: "flex-start" },
  cut: { paddingHorizontal: MARGIN, paddingBottom: 12 },
  body: { paddingHorizontal: MARGIN, gap: 12 },
});
