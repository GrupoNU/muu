import type { Identity } from "@muu/core/mail/write";
import { scheduleLimits } from "@muu/core/mail/triage";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Alert, Keyboard, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { KeysOf } from "../keyboard/KeysOf";
import { useAddressBook, useDraftFiles, useMail, useMailFiles, useMailStore, useOffline, useWriting, useWritten } from "../mail/MailProvider";
import { MailHtml } from "../reader/MailHtml";
import { QuotedToggle } from "../reader/QuotedToggle";
import { accountKey, type Account } from "../state/accounts";
import { identitiesOf } from "../state/mailStore";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Card, GroupTitle } from "../ui/Card";
import { BottomVeil } from "../ui/BottomVeil";
import { CompanyLogo } from "../ui/CompanyLogo";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import { MORE_ICON, ScreenHeader } from "../ui/ScreenHeader";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";
import { AttachSheet } from "./AttachSheet";
import { BodyEditor, canStyle, type BodyEditorRef, type EditorState } from "./BodyEditor";
import { allRecipients, oneLine, RECIPIENT_FIELDS, type LocalDraft, type Person, type Quote, type RecipientField } from "./draft";
import { FileCards } from "./FileCards";
import { FormatBar } from "./FormatBar";
import { arrivals } from "./phoneArrivals";
import { RecipientBox, withAddresses } from "./RecipientBox";
import { ScheduleDialog } from "./ScheduleDialog";
import { signatureFor } from "./useOpening";

const NO_STYLES: EditorState = { styles: [], selected: false, link: "" };
const LABELS = { to: "phone.composeTo", cc: "compose.cc", bcc: "compose.bcc" } as const;

/** One message being written. Everything typed is in {@link Writing} at once; nothing of it lives here. */
export function ComposeScreen({ id }: { readonly id: string }) {
  const draft = useWritten((state) => state.drafts.get(id));
  const router = useRouter();
  const writing = useWriting();
  const gone = draft === undefined;
  useEffect(
    () => () => {
      // However the screen was left: the cross, the system's gesture, or another account.
      writing.leave(id);
    },
    [writing, id],
  );
  useEffect(() => {
    if (gone) router.back();
  }, [gone, router]);
  return draft === undefined ? null : <Editor draft={draft} />;
}

function Editor({ draft }: { readonly draft: LocalDraft }) {
  const { id } = draft;
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const writing = useWriting();
  const store = useMailStore();
  const book = useAddressBook();
  const offline = useOffline();
  const key = accountKey(draft.account);
  const account = useMail((state) => state.accounts.find((one) => one.key === key));
  const identities = useMail((state) => identitiesOf(state.mail[key]));
  const others = useMail((state) => state.accounts.length > 1);
  const unstored = useWritten((state) => state.unstored.has(id));
  const isComing = useSyncExternalStore(arrivals.subscribe, () => arrivals.isComing(id));
  const [copies, setCopies] = useState(draft.cc.length + draft.bcc.length > 0);
  /** Where a key asked to write. */
  const [aimed, setAimed] = useState<{ readonly field: "cc" | "bcc"; readonly times: number }>();
  const [sheet, setSheet] = useState<"attach" | "more" | "schedule" | "from">();
  const [styled, setStyled] = useState(NO_STYLES);
  const [inBody, setInBody] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [keyboard, setKeyboard] = useState(false);
  const editor = useRef<BodyEditorRef>(null);
  const [initial] = useState(draft.body);

  useEffect(() => {
    void book.load(key);
  }, [book, key]);
  useEffect(() => {
    const listeners = [
      Keyboard.addListener("keyboardDidShow", () => { setKeyboard(true); }),
      Keyboard.addListener("keyboardDidHide", () => { setKeyboard(false); }),
    ];
    return () => { for (const listener of listeners) listener.remove(); };
  }, []);
  const say = useCallback((text: string) => {
    setNotice(text);
    AccessibilityInfo.announceForAccessibility(text);
  }, []);

  const everybody = useMemo(() => allRecipients(draft).map(({ email }) => email), [draft]);
  // Those that are still there.
  const strangers = (draft.strangers ?? []).filter((address) => everybody.includes(address));
  const clockGap = useCallback(() => writing.clockGap(draft.account), [writing, draft.account]);
  const suggest = (typed: string) => book.suggest(key, typed, everybody);
  const setPeople = (field: RecipientField) => (people: readonly Person[], typed: string): void => {
    writing.edit(id, (one) => ({ ...one, [field]: people, typed: { ...one.typed, [field]: typed } }));
  };

  const send = (options: { readonly sendAt?: string; readonly anyway?: boolean; readonly noSubject?: boolean } = {}): void => {
    if (isComing) {
      // It would leave without them.
      Alert.alert(t("send.failedTitle"), t("phone.share.stillComing"), [{ text: t("phone.write.ok") }]);
      return;
    }
    // What was being typed when Send was pressed is one more address.
    writing.edit(id, (one) =>
      Object.values(one.typed).every((typed) => typed.trim() === "")
        ? one
        : {
            ...one,
            ...Object.fromEntries(RECIPIENT_FIELDS.map((field) => [field, withAddresses(one[field], one.typed[field] ?? "")])),
            typed: {},
          },
    );
    if (draft.subject.trim() === "" && options.noSubject !== true) {
      Alert.alert(t("phone.write.noSubject"), undefined, [
        { text: t("phone.write.keep"), style: "cancel" },
        { text: t("phone.write.sendAnyway"), onPress: () => { send({ ...options, noSubject: true }); } },
      ]);
      return;
    }
    const answer = writing.send(id, options);
    switch (answer) {
      case undefined:
        router.back();
        return;
      case "sending":
        return;
      case "changedElsewhere":
        Alert.alert(t("phone.write.changedElsewhere"), t("phone.write.changedElsewhereBody"), [
          { text: t("phone.write.keep"), style: "cancel" },
          { text: t("phone.write.sendAnyway"), onPress: () => { send({ ...options, noSubject: true, anyway: true }); } },
        ]);
        return;
      default:
        Alert.alert(
          t("send.failedTitle"),
          t(answer === "noRecipients" ? "phone.write.noRecipients" : answer === "badAddress" ? "phone.write.badAddress" : "phone.write.badFiles"),
          [{ text: t("phone.write.ok") }],
        );
    }
  };

  const goTo = (field: "cc" | "bcc") => (): void => {
    setCopies(true);
    setAimed((before) => ({ field, times: (before?.times ?? 0) + 1 }));
  };

  const toggle: BodyEditorRef["toggle"] = (style, value) => editor.current?.toggle(style, value);

  const discard = (): void => {
    setSheet(undefined);
    Alert.alert(t("phone.write.discardAsk"), t("phone.write.discardBody"), [
      { text: t("phone.write.keep"), style: "cancel" },
      { text: t("phone.write.discard"), style: "destructive", onPress: () => { writing.discard(id); } },
    ]);
  };

  const farthest = scheduleLimits(store.client(key)?.currentSession, draft.account.accountId).maxDelayedSendSeconds;
  const sender = identities.find((one) => one.id === draft.identityId) ?? identities[0];
  const input = { color: colors.strong, fontSize: 15.5 };
  // The one it was to leave from is not there any more: it does not leave until the person chooses.
  const isFromGone = draft.identityId !== undefined && identities.length > 0 && sender?.id !== draft.identityId;
  const canChangeFrom = !isComing && (isFromGone || identities.length > 1 || (others && draft.intent === "new" && draft.files.length === 0));

  return (
    <KeyboardAvoidingView
      behavior="padding"
      style={[
        styles.fill,
        { backgroundColor: colors.background },
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      <KeysOf doing={{}} writing={{ send: () => { send(); }, cc: goTo("cc"), bcc: goTo("bcc") }} />
      <ScreenHeader
        close
        title={t("phone.compose")}
        onBack={() => {
          router.back();
        }}
      >
        <IconButton icon="attach_file" label={t("phone.attach")} onPress={() => { setSheet("attach"); }} />
        <IconButton icon="send_fill" color="link" label={t("phone.send")} onPress={() => { send(); }} />
        <IconButton icon={MORE_ICON} label={t("action.more")} onPress={() => { setSheet("more"); }} />
      </ScreenHeader>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.page}>
        {unstored && <Note danger text={t("phone.write.notStored")} />}
        {draft.changedElsewhere === true && <Note text={t("phone.write.elsewhereChanged")} />}
        {draft.simplified === true && <Note text={t("phone.write.simplified")} />}
        {draft.outside !== undefined && (
          <Text size="note" color="muted" style={styles.outside}>
            {t("phone.share.outside")}
          </Text>
        )}
        {isComing && <Note text={t("phone.share.coming")} />}
        {draft.outside !== undefined && draft.outside.refused > 0 && <Note text={format("phone.share.refused", draft.outside.refused)} />}
        {draft.outside?.isCut === true && <Note text={t("phone.share.cut")} />}
        <Pressable
          disabled={!canChangeFrom}
          accessibilityRole="button"
          accessibilityLabel={`${t("phone.composeFrom")}: ${sender?.email ?? account?.address ?? ""}`}
          accessibilityHint={canChangeFrom ? t("phone.write.changeFrom") : undefined}
          onPress={() => { setSheet("from"); }}
          style={[styles.field, { borderBottomColor: colors.line }]}
        >
          <Text size="message" color="muted">
            {t("phone.composeFrom")}
          </Text>
          {account !== undefined && <CompanyLogo account={account} size={22} />}
          <Text size="message" color="strong" lines={1} style={styles.fill}>
            {sender?.email ?? account?.address}
          </Text>
          {canChangeFrom && <Icon name="keyboard_arrow_down" color="muted" />}
        </Pressable>
        {RECIPIENT_FIELDS.filter((field) => field === "to" || copies).map((field) => (
          <RecipientBox
            key={field}
            label={t(LABELS[field])}
            people={draft[field]}
            typed={draft.typed[field] ?? ""}
            onChange={setPeople(field)}
            suggest={suggest}
            strangers={strangers}
            aimed={aimed?.field === field ? aimed.times : 0}
            autoFocus={field === "to" && draft.to.length === 0 && draft.edits === 0}
            onFocus={() => { setInBody(false); }}
            end={
              field === "to" && (
                <IconButton
                  icon="keyboard_arrow_down"
                  color="muted"
                  label={t(copies ? "phone.write.hideCopies" : "phone.write.showCopies")}
                  state={{ expanded: copies }}
                  onPress={() => {
                    // What has somebody in it is not hidden.
                    setCopies(!copies || draft.cc.length + draft.bcc.length > 0);
                  }}
                />
              )
            }
          />
        ))}
        {strangers.length > 0 && <Note text={format("phone.write.elsewhere", strangers.join(", "))} />}
        <View style={[styles.field, { borderBottomColor: colors.line }]}>
          <TextInput
            accessibilityLabel={t("phone.composeSubject")}
            placeholder={t("phone.composeSubject")}
            placeholderTextColor={colors.muted}
            value={draft.subject}
            onChangeText={(subject) => {
              writing.edit(id, (one) => ({ ...one, subject: oneLine(subject) }));
            }}
            onFocus={() => { setInBody(false); }}
            submitBehavior="submit"
            onSubmitEditing={() => editor.current?.focus()}
            returnKeyType="next"
            style={[styles.input, input]}
          />
        </View>
        <View style={styles.body}>
          <BodyEditor
            ref={editor}
            placeholder={t("phone.composeBody")}
            initial={initial}
            autoFocus={draft.edits === 0 && (draft.intent === "reply" || draft.intent === "replyAll")}
            onChange={(body) => {
              writing.edit(id, (one) => ({ ...one, body }));
            }}
            onState={setStyled}
            onFocus={() => { setInBody(true); }}
          />
          {draft.signature !== undefined && (
            <View style={styles.signature}>
              <Text size="message" color="muted" style={styles.fill}>
                {draft.signature.text}
              </Text>
              <IconButton
                icon="close"
                size={20}
                color="muted"
                label={t("phone.write.removeSignature")}
                onPress={() => {
                  writing.edit(id, ({ signature: _signature, ...one }) => one);
                }}
              />
            </View>
          )}
        </View>
        <FileCards draft={draft} />
        {draft.quoted === true && <Quoted draft={draft} />}
      </ScrollView>
      {notice !== undefined && (
        <Pressable accessibilityRole="button" onPress={() => { setNotice(undefined); }}>
          <Note text={notice} />
        </Pressable>
      )}
      {!keyboard && <BottomVeil />}
      {canStyle && inBody && <FormatBar onToggle={toggle} state={styled} bottom={keyboard ? 0 : insets.bottom} />}

      <AttachSheet open={sheet === "attach"} draft={draft} onClose={() => { setSheet(undefined); }} onNotice={say} />
      <Dialog open={sheet === "more"} onClose={() => { setSheet(undefined); }} from="bottom">
        <View style={styles.top} />
        <Card>
          {/* Without a connection nobody can promise a date: only the server keeps it. */}
          {!offline && (
            <SettingRow first icon="schedule_send" iconColor="text" title={t("schedule.action")} onPress={() => { setSheet("schedule"); }} />
          )}
          <SettingRow icon="draft" iconColor="text" title={t("phone.write.saveDraft")} onPress={() => { setSheet(undefined); router.back(); }} />
          <SettingRow icon="delete" iconColor="text" title={t("phone.write.discard")} onPress={discard} />
        </Card>
      </Dialog>
      <ScheduleDialog
        open={sheet === "schedule"}
        farthest={farthest}
        clockGap={clockGap}
        onClose={() => { setSheet(undefined); }}
        onChoose={(sendAt) => { send({ sendAt }); }}
      />
      <FromSheet
        open={sheet === "from"}
        draft={draft}
        chosen={sender}
        onClose={() => { setSheet(undefined); }}
      />
    </KeyboardAvoidingView>
  );
}

/**
 * The addresses it can be written from. Those of another account only for a new
 * message without files: an answer belongs to the mailbox that got the message.
 */
function FromSheet({ open, draft, chosen, onClose }: { readonly open: boolean; readonly draft: LocalDraft; readonly chosen: Identity | undefined; readonly onClose: () => void }) {
  const { t } = useStrings();
  const writing = useWriting();
  const store = useMailStore();
  const files = useDraftFiles();
  const accounts = useMail((state) => state.accounts);
  const mail = useMail((state) => state.mail);
  const here = accountKey(draft.account);
  const free = draft.intent === "new" && draft.files.length === 0;
  const options = accounts
    .filter((account) => !account.readOnly && (account.key === here || (free && store.reach(account.ref) !== undefined)))
    .flatMap((account) => identitiesOf(mail[account.key]).map((identity) => ({ account, identity })));
  const choose = async (account: Account, identity: Identity): Promise<void> => {
    onClose();
    if (account.key === here) {
      writing.edit(draft.id, (one) => ({ ...one, identityId: identity.id }));
      return;
    }
    const signature = await signatureFor(store, files, account, draft.intent);
    await writing.moveTo(draft.id, account.ref, identity.id, signature);
  };
  return (
    <Dialog open={open} onClose={onClose} from="bottom">
      <GroupTitle>{t("phone.composeFrom")}</GroupTitle>
      <Card>
        {options.map(({ account, identity }, index) => (
          <SettingRow
            key={`${account.key} ${identity.id}`}
            first={index === 0}
            icon="signature"
            title={identity.email}
            body={account.name === identity.email ? identity.name : account.name}
            chosen={account.key === here && identity.id === chosen?.id}
            onPress={() => void choose(account, identity)}
          />
        ))}
      </Card>
      {!free && accounts.length > 1 && (
        <Text size="note" color="muted" style={styles.fixed}>
          {t("phone.write.fromFixed")}
        </Text>
      )}
    </Dialog>
  );
}

const NO_FILES = [] as const;

/** What it answers or passes on. It is not edited: it goes as it came, and can be left out. */
function Quoted({ draft }: { readonly draft: LocalDraft }) {
  const { t } = useStrings();
  const files = useDraftFiles();
  const mailFiles = useMailFiles();
  const writing = useWriting();
  const store = useMailStore();
  const [quote, setQuote] = useState<Quote>();
  const [shown, setShown] = useState(false);
  const { account, id } = draft;
  const show = (): void => {
    setShown(!shown);
    if (quote === undefined) void files.quote({ account, id }).then(setQuote, () => undefined);
  };
  const client = store.client(accountKey(account));
  const parts = useMemo(
    () =>
      draft.files.flatMap(({ blobId, cid, name, type, size }) =>
        blobId === undefined || cid === undefined ? NO_FILES : [{ partId: null, blobId, cid, name, type, size, charset: null, disposition: "inline", language: null, location: null }],
      ),
    [draft.files],
  );
  const source = useMemo(
    () => (client === undefined || mailFiles === undefined ? undefined : { client, files: mailFiles, signInId: account.signInId, accountId: account.accountId }),
    [client, mailFiles, account.signInId, account.accountId],
  );
  return (
    <View style={styles.quoted}>
      <View style={styles.quotedBar}>
        <QuotedToggle open={shown} onPress={show} />
        <View style={styles.fill} />
        <IconButton
          icon="close"
          size={20}
          color="muted"
          label={t("phone.write.removeQuoted")}
          onPress={() => {
            // A message passed on keeps its files: those are listed, and go or stay one by one.
            writing.edit(id, ({ quoted: _quoted, ...one }) => ({ ...one, files: one.files.filter(({ cid }) => cid === undefined) }));
          }}
        />
      </View>
      {shown && quote !== undefined && (
        <MailHtml
          html={quote.html}
          attachments={parts}
          source={source}
          server={account.server}
          images="ask"
          links={false}
          onNotice={() => undefined}
          onDrawn={() => undefined}
          fallback={() => <Text size="message" color="muted" style={styles.asText}>{quote.text}</Text>}
        />
      )}
    </View>
  );
}

function Note({ text, danger = false }: { readonly text: string; readonly danger?: boolean }) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityRole="alert" style={[styles.note, { backgroundColor: colors.caution, borderColor: danger ? colors.danger : colors.cautionLine }]}>
      <Text size="note">{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  page: { flexGrow: 1, width: "100%", maxWidth: 660, alignSelf: "center", paddingBottom: 24 },
  field: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 52, paddingLeft: MARGIN, paddingRight: MARGIN, borderBottomWidth: 1 },
  input: { flex: 1, minHeight: 48, padding: 0 },
  body: { padding: MARGIN, gap: 12 },
  signature: { flexDirection: "row", alignItems: "flex-start" },
  quoted: { paddingTop: 12 },
  quotedBar: { flexDirection: "row", alignItems: "center", paddingLeft: MARGIN, paddingRight: 4 },
  asText: { paddingHorizontal: MARGIN },
  note: { marginHorizontal: MARGIN, marginVertical: 8, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, borderRadius: 14 },
  outside: { paddingHorizontal: MARGIN, paddingVertical: 8 },
  top: { height: 16 },
  fixed: { paddingHorizontal: 32, paddingTop: 12 },
});
