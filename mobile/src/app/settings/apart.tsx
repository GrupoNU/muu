import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Share, StyleSheet, View } from "react-native";

import { allRecipients, type LocalDraft } from "../../compose/draft";
import type { KeptApart } from "../../compose/ownDrafts";
import { toText } from "../../compose/richText";
import { useStrings } from "../../i18n/useStrings";
import { useKept, useMail, useOwnDrafts } from "../../mail/MailProvider";
import type { Account } from "../../state/accounts";
import { useTheme } from "../../theme/ThemeProvider";
import { Button } from "../../ui/Button";
import { Card, GroupNote, GroupTitle } from "../../ui/Card";
import { Dialog } from "../../ui/Dialog";
import { Screen } from "../../ui/Screen";
import { SettingRow } from "../../ui/SettingRow";
import { Text } from "../../ui/Text";

/**
 * What somebody was writing and was kept apart (docs/specs/L2-mobile-store.md §6.5). What is
 * inside is only for who has a session of the same mailbox: the keeper decides, not this.
 */
export default function ApartScreen() {
  const { t } = useStrings();
  const { apart } = useKept();
  return (
    <Screen sunk title={t("phone.kept.screen")}>
      {apart.map((one) => (
        <Apart key={one.name} item={one} />
      ))}
      {apart.length === 0 && <GroupNote>{t("phone.kept.nothing")}</GroupNote>}
    </Screen>
  );
}

type Question = { readonly kind: "take" | "erase"; readonly draft: LocalDraft } | { readonly kind: "eraseAll" };

function Apart({ item }: { readonly item: KeptApart }) {
  const { name, access, address, until } = item;
  const { t, format, region } = useStrings();
  const { colors } = useTheme();
  const router = useRouter();
  const own = useOwnDrafts();
  const accounts = useMail((state) => state.accounts).filter(({ readOnly }) => !readOnly);
  const [read, setDrafts] = useState<readonly LocalDraft[]>();
  const [question, setQuestion] = useState<Question>();
  const [failed, setFailed] = useState(false);
  // What may not be seen any more goes at once, and not when its reading is over.
  const drafts = access === "open" ? read : undefined;
  const day = until === undefined ? undefined : new Date(until).toLocaleDateString(region, { day: "numeric", month: "long" });

  useEffect(() => {
    let isHere = true;
    // Nothing stays on the screen of what may not be seen any more.
    const reading = access === "open" ? own?.readApart(name).catch(() => undefined) : undefined;
    void Promise.resolve(reading).then((found) => {
      if (isHere) setDrafts(found);
    });
    return () => {
      isHere = false;
    };
  }, [own, name, access]);

  const doing = (work: Promise<unknown> | undefined): void => {
    setQuestion(undefined);
    setFailed(false);
    void work?.then(
      (done) => {
        setFailed(done === false);
        if (own?.getKept().apart.some((one) => one.name === name) === true) void own.readApart(name).then(setDrafts, () => undefined);
      },
      () => {
        setFailed(true);
      },
    );
  };
  const take = (draft: LocalDraft, { ref }: Account): void => {
    const work = own?.takeApart(name, draft.id, ref);
    doing(work);
    void work?.then((done) => {
      if (done) router.push({ pathname: "/compose", params: { draft: draft.id } });
    }).catch(() => undefined);
  };

  return (
    <>
      <GroupTitle>{address ?? t("phone.kept.other")}</GroupTitle>
      <Card>
        {(drafts ?? []).map((draft) => (
          <View key={draft.id} style={[styles.draft, { borderBottomColor: colors.line }]}>
            <Text weight="semibold" color="strong" lines={1}>
              {draft.subject === "" ? t("list.noSubject") : draft.subject}
            </Text>
            <Text size="note" color="muted" lines={1}>
              {allRecipients(draft).map(({ email }) => email).join(", ")}
            </Text>
            <Text lines={4}>{toText(draft.body)}</Text>
            <View style={styles.actions}>
              <Button
                label={t("phone.kept.take")}
                onPress={() => {
                  const [only] = accounts;
                  if (accounts.length === 1 && only !== undefined) take(draft, only);
                  else setQuestion({ kind: "take", draft });
                }}
              />
              <Button outlined icon="share" label={t("phone.kept.copy")} onPress={() => void Share.share({ message: `${draft.subject}\n\n${toText(draft.body)}` }).catch(() => undefined)} />
              <Button outlined icon="delete" label={t("phone.kept.erase")} onPress={() => { setQuestion({ kind: "erase", draft }); }} />
            </View>
          </View>
        ))}
        <SettingRow first={(drafts ?? []).length === 0} icon="delete" title={t("phone.kept.eraseAll")} onPress={() => { setQuestion({ kind: "eraseAll" }); }} />
      </Card>
      {(access !== "open" || day !== undefined) && <GroupNote>
        {access === "open"
          ? format("phone.kept.until", day ?? "")
          : access === "signIn"
            ? t("phone.kept.signIn")
            : access === "waiting"
              ? t("phone.kept.waiting")
              : day === undefined ? t("phone.kept.lost") : format("phone.kept.lostUntil", day)}
      </GroupNote>}
      {failed && <GroupNote>{t("phone.kept.notDone")}</GroupNote>}
      {access === "lost" && <View style={styles.button}><Button outlined icon="refresh" label={t("phone.tryAgain")} onPress={() => { doing(own?.tryAgain()); }} /></View>}
      {access === "signIn" && <View style={styles.button}><Button outlined icon="person_add" label={t("phone.signInAgain")} onPress={() => { router.push("/accounts/add"); }} /></View>}
      <Dialog open={question !== undefined} onClose={() => { setQuestion(undefined); }} from="bottom">
        {question?.kind === "take" ? (
          <>
            <GroupTitle>{t("phone.kept.takeTo")}</GroupTitle>
            <Card>
              {accounts.map((account, index) => (
                <SettingRow key={account.key} first={index === 0} icon="edit" title={account.address} onPress={() => { take(question.draft, account); }} />
              ))}
            </Card>
          </>
        ) : (
          <View style={[styles.question, { backgroundColor: colors.sunk }]}>
            <Text accessibilityRole="header" size="title" weight="bold" color="strong">
              {t("phone.kept.sure")}
            </Text>
            <Text color="muted">{t("phone.kept.sureBody")}</Text>
            <Button label={t("phone.kept.erase")} onPress={() => { doing(own?.eraseApart(name, question?.kind === "erase" ? question.draft.id : undefined)); }} />
            <Button outlined label={t("phone.cancel")} onPress={() => { setQuestion(undefined); }} />
          </View>
        )}
      </Dialog>
    </>
  );
}

const styles = StyleSheet.create({
  draft: { padding: 16, gap: 6, borderBottomWidth: 1 },
  actions: { gap: 10, marginTop: 8 },
  question: { padding: 24, gap: 12 },
  button: { paddingHorizontal: 16, paddingTop: 12 },
});
