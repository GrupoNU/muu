import { SEARCH_DEBOUNCE_MS, isSearchable, normalizeQuery } from "@muu/core/mail/search";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { MailList } from "../mail/MailList";
import { useMail, useMailStore } from "../mail/MailProvider";
import { Banner } from "../mail/notices";
import type { Row } from "../state/rows";
import { INBOX, type View as MailView } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { IconButton } from "../ui/IconButton";

/**
 * Searches the current account by words. The filter chips, the suggestions and
 * the operators are epic M10; the screen says so until somebody types.
 */
export default function SearchScreen() {
  const { colors } = useTheme();
  const { t } = useStrings();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const store = useMailStore();
  const [text, setText] = useState("");
  const searching = useMail((state) => state.view.kind === "search");
  const open = useCallback(
    (row: Row) => {
      router.push({
        pathname: "/conversation",
        params: { account: row.account, email: row.latest.id },
      });
    },
    [router],
  );
  const before = useRef<MailView>(INBOX);

  useEffect(() => {
    before.current = store.getState().view;
    return () => {
      void store.show(before.current);
    };
  }, [store]);

  useEffect(() => {
    const query = normalizeQuery(text);
    if (!isSearchable(query)) return undefined;
    const timer = setTimeout(() => void store.show({ kind: "search", text: query }), SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [text, store]);

  return (
    <View
      style={[
        styles.fill,
        { backgroundColor: colors.background },
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      <View style={[styles.bar, { backgroundColor: colors.field }]}>
        <IconButton
          icon={Platform.OS === "ios" ? "arrow_back_ios_new" : "arrow_back"}
          label={t("phone.back")}
          onPress={() => {
            router.back();
          }}
        />
        <TextInput
          autoFocus
          accessibilityLabel={t("phone.search")}
          placeholder={t("phone.search")}
          placeholderTextColor={colors.muted}
          returnKeyType="search"
          autoCorrect={false}
          value={text}
          onChangeText={setText}
          style={[styles.input, { color: colors.strong }]}
        />
        {text !== "" && (
          <IconButton
            icon="close"
            label={t("search.clear")}
            onPress={() => {
              setText("");
            }}
          />
        )}
      </View>
      {searching && isSearchable(normalizeQuery(text)) ? (
        <MailList
          header={<View style={styles.gap} />}
          bottomSpace={insets.bottom + 16}
          onOpen={open}
        />
      ) : (
        <Banner icon="search" title={t("phone.searchHint")} body={t("phone.searchSample")} />
      )}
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
  gap: { height: 8 },
});
