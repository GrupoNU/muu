import { sameKeyword } from "@muu/core/mail/labels";
import { normalizeQuery } from "@muu/core/mail/search";
import { useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Platform, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { mark } from "../build/mark";
import { useStrings } from "../i18n/useStrings";
import { useListKeys } from "../keyboard/listKeys";
import { MailList } from "../mail/MailList";
import { useMail, useMailStore, useOffline, useRecentSearches } from "../mail/MailProvider";
import { SelectionBar, useSelecting } from "../mail/SelectionBar";
import { UndoBar } from "../mail/UndoBar";
import { useBack } from "../mail/useBack";
import { useOpenRow } from "../mail/useOpenRow";
import { useTriage } from "../mail/useTriage";
import { IncludeEverything, NoResults, SearchNotes } from "../search/Explained";
import { Filters } from "../search/Filters";
import { withEverything } from "../search/searchFilters";
import { Suggestions } from "../search/Suggestions";
import { usePeople } from "../search/usePeople";
import { canIncludeEverything, canSearch, planOf, type SearchView } from "../state/search";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { BottomVeil } from "../ui/BottomVeil";
import { IconButton } from "../ui/IconButton";

const NOTHING: readonly never[] = [];

/**
 * Looks for mail. While somebody writes it suggests, and asks nobody; a search is
 * made when they say so. What it found is on the screen only while the box says
 * what was looked for (docs/specs/L2-mobile-search.md).
 */
export default function SearchScreen() {
  const { colors } = useTheme();
  const { t } = useStrings();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const store = useMailStore();
  const offline = useOffline();
  const open = useOpenRow();
  const triage = useTriage();
  const input = useRef<ComponentRef<typeof TextInput>>(null);

  const [text, setText] = useState("");
  /** What was looked for, that is on the list if there was a connection. */
  const [asked, setAsked] = useState<SearchView>();
  const [writing, setWriting] = useState(true);
  const view = useMail((state) => state.view);
  const list = useMail((state) => state.list);

  const accounts = useMail((state) => state.accounts);
  const active = useMail((state) => state.active);
  const everyAccount = useMail((state) => (state.behind ?? state).view.kind === "allInboxes");
  const mail = useMail((state) => state.mail);
  const mine = useMemo(() => accounts.filter(({ key }) => everyAccount || key === active), [accounts, active, everyAccount]);
  const labels = useMemo(() => mine.flatMap(({ key }) => mail[key]?.labels ?? []).filter(({ keyword }, at, all) => all.findIndex((one) => sameKeyword(one.keyword, keyword)) === at), [mine, mail]);
  const [first] = mine;
  const mailboxes = (first === undefined ? undefined : mail[first.key]?.mailboxes) ?? NOTHING;
  const { recent, store: searches } = useRecentSearches(mine);
  const people = usePeople(mine, offline);

  useEffect(
    () => () => {
      void store.leaveSearch();
    },
    [store],
  );
  // Without a connection it is for the phone. With no mail kept there it waits, and is made when there is one.
  useEffect(() => {
    if (asked !== undefined && (!offline || store.canSearchHere(asked))) void store.search(asked);
  }, [asked, offline, store]);

  const write = (next: string): void => {
    setText(next);
    setWriting(true);
    input.current?.focus();
  };
  const run = (next: string): void => {
    const query = normalizeQuery(next);
    if (!canSearch(query)) {
      write(query);
      return;
    }
    mark("asked");
    input.current?.blur();
    setText(query);
    setWriting(false);
    setAsked(store.searchFor(query));
    searches.add(mine.map(({ ref }) => ref), query);
  };

  const isOn = asked !== undefined && view === asked;
  // One that is on the list no more went with its account.
  const showing = asked !== undefined && !writing && asked.text === text && (isOn || !store.hasSearched(asked));
  const selecting = useSelecting() && showing && isOn;
  useListKeys(triage, open, showing && isOn);
  useBack(selecting, () => {
    store.clearSelection();
  });
  // From writing another one, back to what was found.
  useBack(writing && asked !== undefined && isOn, () => {
    input.current?.blur();
    setText(asked?.text ?? "");
    setWriting(false);
  });

  const plans = asked === undefined ? [] : mine.map(({ key }) => planOf(asked, mail[key]?.mailboxes ?? NOTHING));
  const plan = plans.find(({ filter }) => filter !== undefined) ?? plans[0];
  const everything = (): void => {
    run(withEverything(text));
  };

  return (
    <View style={[styles.fill, { backgroundColor: colors.background }]}>
      <View style={[{ paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }, selecting && { backgroundColor: colors.pill }]}>
        {selecting && <SelectionBar triage={triage} />}
        {/* Out of sight and not gone: what was typed, and the keyboard, stay with it. */}
        <View style={selecting && styles.hidden}>
          <View style={[styles.bar, { backgroundColor: colors.field }]}>
            <IconButton
              icon={Platform.OS === "ios" ? "arrow_back_ios_new" : "arrow_back"}
              label={t("phone.back")}
              onPress={() => {
                router.back();
              }}
            />
            <TextInput
              ref={input}
              autoFocus
              accessibilityLabel={t("phone.search")}
              placeholder={t("phone.search")}
              placeholderTextColor={colors.muted}
              selectionColor={colors.accent}
              returnKeyType="search"
              submitBehavior="submit"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              importantForAutofill="no"
              value={text}
              onChangeText={(next) => {
                setText(next);
                setWriting(true);
              }}
              onFocus={() => {
                setWriting(true);
              }}
              onSubmitEditing={({ nativeEvent }) => {
                // What the box has. The last letters may not be in `text` yet.
                run(nativeEvent.text);
              }}
              style={[styles.input, { color: colors.strong }]}
            />
            {text !== "" && (
              <IconButton
                icon="close"
                label={t("search.clear")}
                onPress={() => {
                  write("");
                }}
              />
            )}
          </View>
          <Filters text={text} hasLabels={labels.length > 0} onWrite={write} onRun={run} />
        </View>
      </View>
      <View style={[styles.fill, { paddingLeft: insets.left, paddingRight: insets.right }]}>
        {!showing ? (
          <Suggestions
            text={text}
            recent={recent}
            people={people}
            labels={labels}
            mailboxes={mailboxes}
            bottom={insets.bottom + 16}
            onWrite={write}
            onRun={run}
            onClear={() => {
              searches.clear(mine.map(({ ref }) => ref));
            }}
          />
        ) : plan === undefined ? null : !isOn || plan.filter === undefined ? (
          <NoResults list={undefined} plan={plan} view={asked} />
        ) : (
          <MailList
            header={<SearchNotes view={asked} plan={plan} mailboxes={mailboxes} list={list} onServer={() => void store.refresh()} />}
            bottomSpace={insets.bottom + 16}
            onOpen={open}
            onVerb={triage.run}
            search={{
              empty: (
                <NoResults
                  list={list}
                  plan={plan}
                  view={asked}
                  onRetry={() => void store.refresh()}
                  onMore={() => void store.loadMore()}
                  onEverything={everything}
                />
              ),
              foot: canIncludeEverything(asked) ? <IncludeEverything onPress={everything} /> : null,
            }}
          />
        )}
      </View>
      <BottomVeil />
      <UndoBar bottom={insets.bottom + 8} />
      {triage.sheet}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 52,
    borderRadius: 26,
    marginHorizontal: MARGIN,
    marginTop: 6,
    marginBottom: 4,
    paddingHorizontal: 2,
  },
  input: { flex: 1, minHeight: 48, fontSize: 16, padding: 0, paddingLeft: 4 },
  hidden: { display: "none" },
});
