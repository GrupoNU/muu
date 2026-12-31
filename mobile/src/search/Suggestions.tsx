import type { IndexedAddress } from "@muu/core/mail/addressIndex";
import { activeToken, buildSuggestions, splitOperatorToken, type Suggestion } from "@muu/core/mail/searchSuggestions";
import type { Label } from "@muu/core/mail/labelStore";
import type { Mailbox } from "@muu/core/mail/types";
import { useMemo, type ReactNode } from "react";
import { Keyboard, Pressable, ScrollView, StyleSheet, View } from "react-native";

import { useStrings, type Translator } from "../i18n/useStrings";
import { formatMailbox } from "../mail/labels";
import { Banner } from "../mail/notices";
import { canSearch } from "../state/search";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Avatar } from "../ui/Avatar";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";
import { MarkedText } from "./MarkedText";
import { typedIn } from "./marks";

export interface SuggestionsProps {
  readonly text: string;
  readonly recent: readonly string[];
  readonly people: readonly IndexedAddress[];
  readonly labels: readonly Label[];
  readonly mailboxes: readonly Mailbox[];
  readonly bottom: number;
  readonly onWrite: (text: string) => void;
  readonly onRun: (text: string) => void;
  readonly onClear: () => void;
}

const PEOPLE = 3;
/** Under what matches, a few of the others. */
const OTHERS = 3;

/** What an operator is for, where its name does not say it. */
const MEANS = {
  "from:": "search.options.from",
  "to:": "search.options.to",
  "subject:": "search.options.subject",
  "has:attachment": "search.options.hasAttachment",
  "is:unread": "search.chip.isUnread",
  "is:starred": "mailbox.flagged",
  "in:anywhere": "search.options.scopeAll",
  "label:": "phone.search.label",
} as const satisfies Readonly<Record<string, Parameters<Translator["t"]>[0]>>;

/** What to look for, while it is written. Nothing here asks a server. */
export function Suggestions({ text, recent, people, labels, mailboxes, bottom, onWrite, onRun, onClear }: SuggestionsProps) {
  const strings = useStrings();
  const { t, format } = strings;
  const suggestions = useMemo(
    () => buildSuggestions({ input: text, recent, labels, mailboxes, addresses: people, people: PEOPLE }),
    [text, recent, labels, mailboxes, people],
  );
  const empty = text.trim() === "";
  const shown = new Set(suggestions.map(({ value }) => value));
  const others = empty ? recent : recent.filter((one) => !shown.has(one) && one !== text.trim()).slice(0, OTHERS);
  // The values of an operator stand alone: anything else would not answer it.
  const token = activeToken(text);
  const answering = splitOperatorToken(token);
  const typed = answering?.value ?? (suggestions.some(({ kind }) => kind === "person") ? text : token);
  const choose = ({ value }: Suggestion): void => {
    if (value.endsWith(":")) onWrite(value);
    else onRun(value);
  };
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      onScrollBeginDrag={() => {
        Keyboard.dismiss();
      }}
      accessibilityLabel={t("search.suggestions.label")}
      contentContainerStyle={{ paddingBottom: bottom }}
    >
      {!empty &&
        suggestions.map((suggestion) => (
          <Line key={suggestion.id} suggestion={suggestion} typed={typed} mailboxes={mailboxes} strings={strings} onPress={() => { choose(suggestion); }} />
        ))}
      {!empty && canSearch(text) && (
        <Row icon="search" label={format("search.allResults", text.trim())} onPress={() => { onRun(text); }}>
          <Text lines={2}>{format("search.allResults", text.trim())}</Text>
        </Row>
      )}
      {others.length > 0 && answering === undefined && (
        <>
          <View style={styles.heading}>
            <Text accessibilityRole="header" size="section" weight="medium" color="muted" style={styles.fill}>
              {t("phone.search.recent")}
            </Text>
            <Pressable accessibilityRole="button" accessibilityLabel={t("search.suggestions.clearRecent")} onPress={onClear} style={styles.clear}>
              <Text size="subject" weight="medium" color="link">
                {t("phone.search.clear")}
              </Text>
            </Pressable>
          </View>
          {others.map((one) => (
            <Row key={one} icon="history" label={one} onPress={() => { onRun(one); }}>
              <Text lines={1}>{one}</Text>
            </Row>
          ))}
        </>
      )}
      {empty && others.length === 0 && <Banner icon="search" title={t("phone.searchHint")} body={t("phone.searchTip")} />}
    </ScrollView>
  );
}

const ICONS: Partial<Record<Suggestion["kind"], IconName>> = { recent: "history", label: "label" };

function Line({ suggestion, typed, mailboxes, strings, onPress }: { readonly suggestion: Suggestion; readonly typed: string; readonly mailboxes: readonly Mailbox[]; readonly strings: Translator; readonly onPress: () => void }) {
  const { kind, label, person, id } = suggestion;
  const { t, format } = strings;
  if (person !== undefined) {
    const { displayName, email } = person;
    const named = displayName !== undefined && displayName !== "" && displayName !== email;
    return (
      <Row avatar={named ? displayName : email} label={format("phone.write.person", displayName ?? "", email)} onPress={onPress}>
        <MarkedText pieces={typedIn(named ? displayName : email, typed)} lines={1} />
        {named && (
          <Text size="note" color="muted" lines={1}>
            {email}
          </Text>
        )}
      </Row>
    );
  }
  const folder = id.startsWith("value:in:") ? mailboxes.find((mailbox) => id === `value:in:${mailbox.id}`) : undefined;
  const name = folder === undefined ? label : formatMailbox(folder, strings);
  const means = MEANS[label as keyof typeof MEANS] as (typeof MEANS)[keyof typeof MEANS] | undefined;
  const icon = folder !== undefined ? "folder" : id.startsWith("value:label:") ? "label" : (ICONS[kind] ?? "search");
  return (
    <Row icon={icon} label={means === undefined ? name : `${name}, ${t(means)}`} onPress={onPress}>
      <MarkedText pieces={typedIn(name, typed)} lines={1} />
      {means !== undefined && (
        <Text size="note" color="muted" lines={1}>
          {t(means)}
        </Text>
      )}
    </Row>
  );
}

function Row({ icon, avatar, label, onPress, children }: { readonly icon?: IconName; readonly avatar?: string; readonly label: string; readonly onPress: () => void; readonly children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} android_ripple={{ color: colors.line }} onPress={onPress} style={styles.row}>
      <View style={styles.sign}>{avatar !== undefined ? <Avatar name={avatar} /> : icon !== undefined && <Icon name={icon} color="muted" />}</View>
      <View style={styles.fill}>{children}</View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  row: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 52, paddingHorizontal: MARGIN, paddingVertical: 7 },
  sign: { width: 40, alignItems: "center" },
  clear: { minHeight: 48, minWidth: 48, justifyContent: "center", paddingHorizontal: 8 },
  heading: { flexDirection: "row", alignItems: "center", minHeight: 48, paddingLeft: MARGIN, paddingRight: 8 },
});
