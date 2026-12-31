import type { Email } from "@muu/core/mail/types";
import { displaySubject, senderLabel } from "@muu/core/mail/threading";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { setCursor } from "../keyboard/cursor";
import type { Doing } from "../keyboard/keys";
import { KeysOf } from "../keyboard/KeysOf";
import { useGoing, verbKeys } from "../keyboard/listKeys";
import { useMail, useMailFiles, useMailStore, useOffline } from "../mail/MailProvider";
import { Empty, OfflineBanner, ReadOnlyBanner } from "../mail/notices";
import { UndoBar } from "../mail/UndoBar";
import { useOpenRow } from "../mail/useOpenRow";
import { useTriage } from "../mail/useTriage";
import { VERBS, verbsFor, type RowVerb } from "../mail/verbs";
import { Drawn } from "../reader/drawn";
import { MessageView } from "../reader/MessageView";
import { MessageSheet } from "../reader/MessageSheet";
import { Nearness, NearnessProvider } from "../reader/nearness";
import { useConversation } from "../reader/useConversation";
import type { AccountKey } from "../state/accounts";
import { isRowStarred, makeRow, type Row } from "../state/rows";
import { byRole } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import type { IconName } from "../ui/iconPaths";
import { MORE_ICON, ScreenHeader } from "../ui/ScreenHeader";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";

/** Older messages stay listed up to here; more of them fold into one line. */
const LISTED = 4;

/** What stays in the bar of the reader. */
const IN_BAR: readonly RowVerb[] = ["archive", "delete"];

export default function ConversationScreen() {
  const { account, email } = useLocalSearchParams<{ account: string; email: string }>();
  // The next conversation comes to this same screen, and starts from nothing.
  return <Reader key={`${account}/${email}`} account={account as AccountKey} opened={email} />;
}

function Reader({ account, opened }: { readonly account: AccountKey; readonly opened: string }) {
  const { colors, largeText } = useTheme();
  const { t, format } = useStrings();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const store = useMailStore();
  const triage = useTriage();
  const offline = useOffline();
  const mail = useMail((state) => state.mail[account]);
  // What can be done depends on the list behind.
  useMail((state) => state.view);
  const { status, error, messages: read, expanded, textError, toggle, retry } = useConversation(account, opened);
  // One that was erased here is nowhere. If they all were, the screen is on its way out with them.
  const left = read.filter(({ mailboxIds }) => Object.keys(mailboxIds ?? {}).length > 0);
  const all = left.length === 0 ? read : left;
  /** The message whose ⋮ is open, by its id. */
  const [more, setMore] = useState<string>();
  const [showTrash, setShowTrash] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [notice, setNotice] = useState<string>();

  const files = useMailFiles();
  const drawn = useMemo(() => (files === undefined ? undefined : new Drawn(files)), [files]);
  const [nearness] = useState(() => new Nearness());

  const owner = store.account(account);
  const client = store.client(account);
  const reading = store.reading(account);
  const kept = reading?.files;
  // Without a connection the phone knows which folder is Spam, and its rules are the same.
  const folders = mail?.mailboxes ?? reading?.folders ?? [];
  const signInId = owner?.ref.signInId;
  // A server that does not answer takes nothing away. With anything else, what is open is not to be read any more.
  const trouble = useMail((state) => state.trouble[state.accounts.find(({ key }) => key === account)?.ref.signInId ?? ""]?.kind);
  const isShut = owner === undefined || (trouble !== undefined && trouble !== "unreachable");
  const accountId = owner?.ref.accountId;
  const source = useMemo(
    () =>
      isShut || files === undefined || signInId === undefined || accountId === undefined
        ? undefined
        : { client, files, signInId, accountId, kept, drawn },
    [isShut, client, kept, files, signInId, accountId, drawn],
  );
  // The pictures of the conversation do not stay in clear behind it.
  useEffect(() => {
    if (isShut) return undefined;
    drawn?.enter();
    return () => {
      drawn?.leave();
    };
  }, [drawn, isShut]);
  const { height } = useWindowDimensions();
  useEffect(() => {
    nearness.resize(height);
  }, [nearness, height]);
  const trash = byRole(folders, "trash")?.id ?? "";
  const isThrown = (email: Email): boolean => email.mailboxIds?.[trash] === true;
  // Somebody reading in Trash sees what is there. Elsewhere, what was thrown away is only named.
  const [inTrash, setInTrash] = useState<boolean>();
  if (inTrash === undefined && status === "ready") setInTrash(all.some((email) => email.id === opened && isThrown(email)));
  const thrown = inTrash === true ? [] : all.filter(isThrown);
  const gone = all.length - thrown.length === 0;
  const messages = showTrash || gone ? all : all.filter((email) => !thrown.includes(email));
  const latest = messages.find((email) => email.id === opened) ?? messages[messages.length - 1];
  const newest = messages[messages.length - 1];
  const back = (): void => {
    router.back();
  };
  const going = useGoing();
  const open = useOpenRow();

  if (isShut || status !== "ready" || latest === undefined || newest === undefined) {
    return (
      <View style={[styles.fill, { backgroundColor: colors.background, paddingTop: insets.top }]}>
        <KeysOf doing={{ ...going, back }} />
        <ScreenHeader onBack={back} />
        <View style={[styles.fill, styles.centre]}>
          {status === "loading" && !isShut ? (
            <ActivityIndicator accessibilityLabel={t("reader.loading")} color={colors.accent} />
          ) : (
            <Empty title={t(error === "network" ? "phone.conversationNotHere" : status === "failed" ? "reader.loadFailed" : "phone.conversationGone")} />
          )}
        </View>
      </View>
    );
  }

  const row = makeRow(account, latest, messages);
  /** To where the account says: the list, or the conversation next to this one on it. */
  const leave = (): void => {
    const { rows } = store.getState().list;
    const at = rows.findIndex(({ key }) => key === row.key);
    const advance = mail?.autoAdvance ?? "list";
    const next = advance === "list" || at < 0 ? undefined : rows[advance === "newer" ? at - 1 : at + 1];
    // A draft is not read, it is gone on with.
    if (next === undefined || next.latest.keywords?.$draft === true) back();
    else router.replace({ pathname: "/conversation", params: { account: next.account, email: next.latest.id } });
  };
  const deleteOne = (email: Email): void => {
    setMore(undefined);
    const others = messages.filter((other) => other.id !== email.id && !thrown.includes(other));
    if (others.length === 0) {
      triage.deleteMessage(account, email, leave);
      return;
    }
    const last = others[others.length - 1];
    triage.deleteMessage(account, email, () => {
      // The last one is always open: it is what the person comes for.
      if (last !== undefined && !expanded.has(last.id)) toggle(last.id);
    });
  };
  const verbs = verbsFor(store, [row]);
  // The draft of an answer is in its conversation too: that one is gone on with, not answered.
  const answered = messages.filter((email) => email.keywords?.$draft !== true).at(-1) ?? newest;
  const near = (by: number): Row | undefined => {
    const { rows } = store.getState().list;
    const at = rows.findIndex(({ key }) => key === row.key);
    return at < 0 ? undefined : rows[at + by];
  };
  /** The conversation above or below this one on its list. */
  const walk = (next: Row | undefined): void => {
    if (next === undefined) return;
    setCursor({ key: next.key, at: store.getState().list.rows.indexOf(next) });
    open(next, true);
  };
  const reply = (intent: "reply" | "replyAll" | "forward" | "draft", id = answered.id): void => {
    setMore(undefined);
    router.push({ pathname: "/compose", params: { account, email: id, intent } });
  };
  const isStarred = isRowStarred(row);
  const chosen = all.find(({ id }) => id === more);
  const folder = mail?.mailboxes.find((mailbox) => latest.mailboxIds?.[mailbox.id] === true);
  const folded = messages.filter((email) => !expanded.has(email.id));
  const gather = !showAll && folded.length > (largeText ? 0 : LISTED);
  const listed = gather ? messages.filter((email) => expanded.has(email.id)) : messages;

  const doing: Doing = {
    ...going,
    ...verbKeys(store, triage, () => [row], leave),
    back,
    next: () => { walk(near(1)); },
    previous: () => { walk(near(-1)); },
    archiveAndAdvance: ({ direction }) => {
      const next = near(direction === "next" ? 1 : -1);
      if (verbs.includes("archive")) triage.run("archive", [row], () => { if (next === undefined) back(); else walk(next); });
    },
    expandConversation: ({ expand }) => {
      setShowAll(expand);
      for (const { id } of messages) if (expanded.has(id) !== (expand || id === newest.id)) toggle(id);
    },
    ...(owner.readOnly ? {} : { reply: () => { reply("reply"); }, replyAll: () => { reply("replyAll"); }, forward: () => { reply("forward"); } }),
  };

  return (
    <View
      style={[
        styles.fill,
        { backgroundColor: colors.background },
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      <KeysOf doing={doing} />
      <ScreenHeader onBack={back}>
        {verbs
          .filter((verb) => IN_BAR.includes(verb))
          .map((verb) => (
            <IconButton key={verb} icon={VERBS[verb].icon} label={t(VERBS[verb].label)} onPress={() => { triage.run(verb, [row], leave); }} />
          ))}
        <IconButton icon="mark_email_unread" label={t("action.markUnread")} onPress={() => { triage.run("markUnread", [row], back); }} />
        <IconButton
          icon={MORE_ICON}
          label={t("action.more")}
          onPress={() => {
            triage.more([row], {
              onLeave: leave,
              title: displaySubject(latest.subject),
              extra: <BlockRow sender={senderLabel(newest) ?? ""} onPress={(verb) => { triage.close(); setNotice(format("phone.verbLater", verb)); }} />,
            });
          }}
        />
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
              triage.run(isStarred ? "unstar" : "star", [row]);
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
              triage.run("spam", [row], leave);
            }}
            inSpam={folders.some(({ id, role }) => role === "junk" && email.mailboxIds?.[id] === true)}
            askImages={mail?.imagesPolicy === "ask"}
            missing={textError === undefined ? undefined : textError === "network" ? "offline" : "failed"}
            onRetry={retry}
            source={source}
          />
        ))}
        {thrown.length > 0 && !gone && !showTrash && (
          <View style={[styles.thrown, { borderTopColor: colors.line }]}>
            <Text size="note" color="muted" style={styles.fill}>
              {format("phone.inTrash", thrown.length)}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("phone.showThem")}: ${format("phone.inTrash", thrown.length)}`}
              onPress={() => { setShowTrash(true); }}
              style={styles.show}
            >
              <Text size="subject" weight="semibold" color="link">
                {t("phone.showThem")}
              </Text>
            </Pressable>
          </View>
        )}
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
      <UndoBar bottom={insets.bottom + 76} />
      <MessageSheet
        open={chosen !== undefined}
        title={chosen === undefined ? "" : [senderLabel(chosen), chosen.preview].filter(Boolean).join(" · ")}
        inTrash={chosen !== undefined && isThrown(chosen)}
        onReply={owner.readOnly || more === undefined || chosen?.keywords?.$draft === true ? undefined : (intent) => { reply(intent, more); }}
        onDelete={() => { if (chosen !== undefined) deleteOne(chosen); }}
        onClose={() => { setMore(undefined); }}
      />
      {triage.sheet}
    </View>
  );
}

/** Its place is final. What it does needs the filters, that are of another epic. */
function BlockRow({ sender, onPress }: { readonly sender: string; readonly onPress: (verb: string) => void }) {
  const { format } = useStrings();
  const verb = format("phone.blockSender", sender);
  return <SettingRow first icon="block" iconColor="text" title={verb} onPress={() => { onPress(verb); }} />;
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
  thrown: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: MARGIN, borderTopWidth: 1 },
  show: { minHeight: 48, minWidth: 48, justifyContent: "center" },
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
