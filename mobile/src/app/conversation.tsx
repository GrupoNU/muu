import { displaySubject, senderLabel } from "@muu/core/mail/threading";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { useMail, useMailFiles, useMailStore, useOffline } from "../mail/MailProvider";
import { Empty, OfflineBanner, ReadOnlyBanner } from "../mail/notices";
import { useAct } from "../mail/useAct";
import { MessageView } from "../reader/MessageView";
import { MoreSheet } from "../reader/MoreSheet";
import { Nearness, NearnessProvider } from "../reader/nearness";
import { useConversation } from "../reader/useConversation";
import type { AccountKey } from "../state/accounts";
import type { RowAction } from "../state/mailStore";
import { isRowStarred, makeRow } from "../state/rows";
import { canArchive } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import type { IconName } from "../ui/iconPaths";
import { MORE_ICON, ScreenHeader } from "../ui/ScreenHeader";
import { Text } from "../ui/Text";

/** Older messages stay listed up to here; more of them fold into one line. */
const LISTED = 4;

export default function ConversationScreen() {
  const params = useLocalSearchParams<{ account: string; email: string }>();
  const account = params.account as AccountKey;
  const { colors, largeText } = useTheme();
  const { t, format } = useStrings();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const store = useMailStore();
  const actOn = useAct();
  const offline = useOffline();
  const mail = useMail((state) => state.mail[account]);
  const view = useMail((state) => state.view);
  const { status, error, messages, expanded, textError, toggle, retry } = useConversation(account, params.email);
  /** The ⋮ of the conversation, or that of one message, by its id. */
  const [more, setMore] = useState<string | boolean>(false);
  const [showAll, setShowAll] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [starred, setStarred] = useState<boolean>();

  const files = useMailFiles();
  const [nearness] = useState(() => new Nearness());

  const owner = store.account(account);
  const client = store.client(account);
  const reading = store.reading(account);
  const kept = reading?.files;
  // Without a connection the phone knows which folder is Spam, and its rules are the same.
  const folders = mail?.mailboxes ?? reading?.folders ?? [];
  const signInId = owner?.ref.signInId;
  const accountId = owner?.ref.accountId;
  const source = useMemo(
    () =>
      files === undefined || signInId === undefined || accountId === undefined
        ? undefined
        : { client, files, signInId, accountId, kept },
    [client, kept, files, signInId, accountId],
  );
  const { height } = useWindowDimensions();
  useEffect(() => {
    nearness.resize(height);
  }, [nearness, height]);
  const latest = messages.find((email) => email.id === params.email) ?? messages[messages.length - 1];
  const newest = messages[messages.length - 1];
  const back = (): void => {
    router.back();
  };
  const later = (verb: string): void => {
    setMore(false);
    setNotice(format("phone.verbLater", verb));
  };

  if (status !== "ready" || latest === undefined || newest === undefined || owner === undefined) {
    return (
      <View style={[styles.fill, { backgroundColor: colors.background, paddingTop: insets.top }]}>
        <ScreenHeader onBack={back} />
        <View style={[styles.fill, styles.centre]}>
          {status === "loading" ? (
            <ActivityIndicator accessibilityLabel={t("reader.loading")} color={colors.accent} />
          ) : (
            <Empty title={t(error === "network" ? "phone.conversationNotHere" : status === "failed" ? "reader.loadFailed" : "phone.conversationGone")} />
          )}
        </View>
      </View>
    );
  }

  const row = makeRow(account, latest, messages);
  const act = (action: RowAction): void => {
    actOn(action, [row]);
  };
  const leave = (action: RowAction): void => {
    actOn(action, [row], back);
  };
  // The draft of an answer is in its conversation too: that one is gone on with, not answered.
  const answered = messages.filter((email) => email.keywords?.$draft !== true).at(-1) ?? newest;
  const reply = (intent: "reply" | "replyAll" | "forward" | "draft", id = answered.id): void => {
    setMore(false);
    router.push({ pathname: "/compose", params: { account, email: id, intent } });
  };
  const isStarred = starred ?? isRowStarred(row);
  const folder = mail?.mailboxes.find((mailbox) => latest.mailboxIds?.[mailbox.id] === true);
  const folded = messages.filter((email) => !expanded.has(email.id));
  const gather = !showAll && folded.length > (largeText ? 0 : LISTED);
  const listed = gather ? messages.filter((email) => expanded.has(email.id)) : messages;

  return (
    <View
      style={[
        styles.fill,
        { backgroundColor: colors.background },
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      <ScreenHeader onBack={back}>
        {canArchive(view, mail?.mailboxes ?? []) && (
          <IconButton icon="archive" label={t("action.archive")} onPress={() => { leave("archive"); }} />
        )}
        <IconButton icon="delete" label={t("phone.delete")} onPress={() => { leave("delete"); }} />
        <IconButton icon="mark_email_unread" label={t("action.markUnread")} onPress={() => { leave("markUnread"); }} />
        <IconButton icon={MORE_ICON} label={t("action.more")} onPress={() => { setMore(true); }} />
      </ScreenHeader>
      <NearnessProvider value={nearness}>
      <ScrollView
        style={styles.fill}
        contentContainerStyle={styles.page}
        scrollEventThrottle={100}
        onScroll={() => {
          nearness.changed();
        }}
      >
        {offline && <OfflineBanner />}
        <View style={styles.subject}>
          <View style={styles.titleLine}>
            <Text accessibilityRole="header" size="title" weight="bold" color="strong" style={styles.title}>
              {displaySubject(latest.subject) || t("list.noSubject")}
            </Text>
            {folder?.role === "inbox" && !largeText && (
              <Text
                size="time"
                weight="medium"
                color="muted"
                style={{ ...styles.folder, backgroundColor: colors.field }}
              >
                {t("mailbox.inbox")}
              </Text>
            )}
          </View>
          <IconButton
            icon={isStarred ? "star_fill" : "star"}
            color={isStarred ? "star" : "text"}
            label={t(isStarred ? "action.unflag" : "action.flag")}
            onPress={() => {
              setStarred(!isStarred);
              act(isStarred ? "unstar" : "star");
            }}
          />
        </View>
        {gather && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${folded.length} ${format("phone.previousMessages", folded.length)}`}
            accessibilityState={{ expanded: false }}
            android_ripple={{ color: colors.line }}
            onPress={() => {
              setShowAll(true);
            }}
            style={[styles.gathered, { borderTopColor: colors.line }]}
          >
            <View style={[styles.number, { borderColor: colors.outline }]}>
              <Text allowFontScaling={false} weight="semibold">
                {folded.length}
              </Text>
            </View>
            <Text size="small">{format("phone.previousMessages", folded.length)}</Text>
          </Pressable>
        )}
        {listed.map((email) => (
          <MessageView
            key={email.id}
            email={email}
            account={owner}
            ownName={mail?.ownName ?? owner.address}
            expanded={expanded.has(email.id)}
            last={email.id === newest.id}
            onToggle={() => {
              toggle(email.id);
            }}
            onReply={() => {
              reply(email.keywords?.$draft === true ? "draft" : "reply", email.id);
            }}
            onMore={() => {
              setMore(email.id);
            }}
            onNotice={setNotice}
            onSpam={() => {
              later(t("action.spam"));
            }}
            inSpam={folders.some(({ id, role }) => role === "junk" && email.mailboxIds?.[id] === true)}
            askImages={mail?.imagesPolicy === "ask"}
            missing={textError === undefined ? undefined : textError === "network" ? "offline" : "failed"}
            onRetry={retry}
            source={source}
          />
        ))}
      </ScrollView>
      </NearnessProvider>
      {notice !== undefined && <Notice text={notice} onClose={() => { setNotice(undefined); }} />}
      {owner.readOnly ? (
        <ReadOnlyBanner bottom={insets.bottom + 10} />
      ) : (
      <View
        style={[
          styles.foot,
          { borderTopColor: colors.line, paddingBottom: insets.bottom + 10 },
        ]}
      >
        <FootButton icon="reply" onPress={() => { reply("reply"); }} label={t("action.reply")} />
        <FootButton icon="reply_all" onPress={() => { reply("replyAll"); }} label={t("phone.toAll")} spoken={t("action.replyAll")} />
        <FootButton icon="forward" onPress={() => { reply("forward"); }} label={t("action.forward")} />
      </View>
      )}
      <MoreSheet
        open={more !== false}
        onReply={
          owner.readOnly || typeof more !== "string"
            ? undefined
            : (intent) => {
                reply(intent, more);
              }
        }
        title={displaySubject(latest.subject) ?? ""}
        sender={senderLabel(newest) ?? ""}
        onClose={() => {
          setMore(false);
        }}
        onVerb={later}
      />
    </View>
  );
}

/** A line about something that did not happen, dismissed with a tap. */
function Notice({ text, onClose }: { readonly text: string; readonly onClose: () => void }) {
  const { colors } = useTheme();
  const { t } = useStrings();
  return (
    <View accessibilityLiveRegion="polite" style={[styles.notice, { backgroundColor: colors.field }]}>
      <Text size="small" style={styles.fill}>
        {text}
      </Text>
      <IconButton icon="close" size={20} label={t("phone.close")} onPress={onClose} />
    </View>
  );
}

function FootButton({
  icon,
  label,
  spoken = label,
  onPress,
}: {
  readonly icon: IconName;
  readonly label: string;
  readonly spoken?: string;
  readonly onPress: () => void;
}): ReactNode {
  const { colors, largeText } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spoken}
      android_ripple={{ color: colors.line }}
      onPress={onPress}
      style={[styles.footButton, largeText && styles.stacked, { borderColor: colors.outline }]}
    >
      <Icon name={icon} size={largeText ? 26 : 20} color="strong" />
      <Text
        size="note"
        weight="semibold"
        color="strong"
        lines={1}
        maxFontSizeMultiplier={1.35}
        adjustsFontSizeToFit
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  centre: { justifyContent: "center" },
  page: { width: "100%", maxWidth: 660, alignSelf: "center", paddingBottom: 16 },
  subject: { flexDirection: "row", alignItems: "flex-start", paddingLeft: MARGIN, paddingRight: 4, paddingBottom: 6 },
  titleLine: { flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingTop: 10 },
  title: { flexShrink: 1 },
  folder: { borderRadius: 5, paddingHorizontal: 7, lineHeight: 20, overflow: "hidden" },
  gathered: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 60,
    paddingHorizontal: MARGIN,
    borderTopWidth: 1,
  },
  number: { width: 40, height: 40, borderRadius: 20, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  notice: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 12,
    marginBottom: 8,
    paddingLeft: 16,
    borderRadius: 14,
  },
  foot: { flexDirection: "row", gap: 8, paddingTop: 10, paddingHorizontal: MARGIN, borderTopWidth: 1 },
  footButton: {
    flex: 1,
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 4,
    borderWidth: 1,
    borderRadius: 26,
    overflow: "hidden",
  },
  stacked: { flexDirection: "column", gap: 2, paddingVertical: 9, borderRadius: 18 },
});
