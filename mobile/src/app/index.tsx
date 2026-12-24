import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, BackHandler, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { AccountSwitcher } from "../mail/AccountSwitcher";
import { ComposeButton } from "../mail/ComposeButton";
import { MailList, SectionTitle } from "../mail/MailList";
import { useActiveAccount, useMail, useMailStore, useOffline } from "../mail/MailProvider";
import { MenuDrawer } from "../mail/MenuDrawer";
import { SearchBar } from "../mail/SearchBar";
import { SelectionBar } from "../mail/SelectionBar";
import { UndoBar } from "../mail/UndoBar";
import { viewTitle } from "../mail/labels";
import { Empty, OfflineBanner } from "../mail/notices";
import type { Row } from "../state/rows";
import { canArchive, INBOX, type View as MailView } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";

/** The list: the app's first screen, and the one everything returns to. */
export default function ListScreen() {
  const { colors } = useTheme();
  const strings = useStrings();
  const { t } = strings;
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const store = useMailStore();
  const account = useActiveAccount();
  const offline = useOffline();
  const state = useMail((current) => current);
  const [overlay, setOverlay] = useState<"menu" | "accounts">();
  const { view, selection, undo, failedAction } = state;
  const selected = selection.size > 0;
  const open = useCallback(
    (row: Row) => {
      router.push({
        pathname: "/conversation",
        params: { account: row.account, email: row.latest.id },
      });
    },
    [router],
  );

  useBack(selected, () => {
    store.clearSelection();
  });
  // From any other folder, back goes to the inbox before it leaves the app.
  useBack(!selected && view.kind !== "inbox" && view.kind !== "allInboxes", () => {
    void store.show(INBOX);
  });

  useEffect(() => {
    if (failedAction > 0) AccessibilityInfo.announceForAccessibility(t("action.failedTitle"));
  }, [failedAction, t]);

  if (account === undefined) {
    return (
      <View style={[styles.fill, styles.centre, { backgroundColor: colors.background }]}>
        {state.startError === undefined ? (
          <ActivityIndicator accessibilityLabel={t("list.loading")} color={colors.accent} />
        ) : (
          <Empty title={t("list.loadFailed")} />
        )}
      </View>
    );
  }

  const mail = state.mail[account.key];
  const go = (path: "/search" | "/compose" | "/settings" | "/scheduled" | "/accounts" | "/accounts/add"): void => {
    setOverlay(undefined);
    router.push(path);
  };
  const show = (next: MailView): void => {
    setOverlay(undefined);
    void store.show(next);
  };
  const foot = insets.bottom + 12;

  return (
    <View style={[styles.fill, { backgroundColor: colors.background }]}>
      <View
        style={[
          { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
          selected && { backgroundColor: colors.pill },
        ]}
      >
        {selected ? (
          <SelectionBar
            rows={store.selectedRows()}
            canArchive={canArchive(view, mail?.mailboxes ?? [])}
            onAction={(action) => void store.act(action, store.selectedRows())}
            onClose={() => {
              store.clearSelection();
            }}
          />
        ) : (
          <SearchBar
            account={account}
            ownName={mail?.ownName ?? account.address}
            together={view.kind === "allInboxes"}
            onMenu={() => {
              setOverlay("menu");
            }}
            onSearch={() => {
              go("/search");
            }}
            onAccounts={() => {
              setOverlay("accounts");
            }}
          />
        )}
      </View>
      <View style={[styles.fill, { paddingLeft: insets.left, paddingRight: insets.right }]}>
        <MailList
          bottomSpace={foot + 76}
          onOpen={open}
          header={
            <>
              {offline && <OfflineBanner />}
              <SectionTitle>{viewTitle(view, mail, strings)}</SectionTitle>
            </>
          }
        />
      </View>
      {!selected && (
        <ComposeButton
          bottom={undo === undefined ? foot : foot + 64}
          onPress={() => {
            go("/compose");
          }}
        />
      )}
      {undo !== undefined && <UndoBar key={undo.id} offer={undo} bottom={insets.bottom + 8} />}
      <MenuDrawer
        open={overlay === "menu"}
        onClose={() => {
          setOverlay(undefined);
        }}
        onView={show}
        onScheduled={() => {
          go("/scheduled");
        }}
        onSettings={() => {
          go("/settings");
        }}
      />
      <AccountSwitcher
        open={overlay === "accounts"}
        onClose={() => {
          setOverlay(undefined);
        }}
        onAccount={(key) => {
          setOverlay(undefined);
          void store.switchAccount(key);
        }}
        onAll={() => {
          show({ kind: "allInboxes" });
        }}
        onAdd={() => {
          go("/accounts/add");
        }}
        onManage={() => {
          go("/accounts");
        }}
      />
    </View>
  );
}

/** Takes Android's back gesture while `active`, only with this screen in front. */
function useBack(active: boolean, onBack: () => void): void {
  useFocusEffect(
    useCallback(() => {
      if (!active) return undefined;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        onBack();
        return true;
      });
      return () => {
        subscription.remove();
      };
    }, [active, onBack]),
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  centre: { alignItems: "center", justifyContent: "center" },
});
