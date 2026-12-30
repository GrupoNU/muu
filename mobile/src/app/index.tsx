import type { Email, Mailbox } from "@muu/core/mail/types";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, BackHandler, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AddAccount } from "../accounts/AddAccount";
import { wordsFor } from "../accounts/problems";
import { TroubleView } from "../accounts/TroubleView";
import { KeptBanner } from "../compose/KeptBanner";
import { OutgoingBanners } from "../compose/OutgoingBanners";
import { useSendBar } from "../compose/SendBar";
import { useStrings } from "../i18n/useStrings";
import { AccountSwitcher } from "../mail/AccountSwitcher";
import { ComposeButton } from "../mail/ComposeButton";
import { MailList, SectionTitle } from "../mail/MailList";
import {
  useActiveAccount,
  useKept,
  useMail,
  useMailStore,
  useOffline,
  useResumed,
  useStage,
  useTrouble,
} from "../mail/MailProvider";
import { MenuDrawer } from "../mail/MenuDrawer";
import { SearchBar } from "../mail/SearchBar";
import { SelectionBar } from "../mail/SelectionBar";
import { UndoBar } from "../mail/UndoBar";
import { useAct } from "../mail/useAct";
import { viewTitle } from "../mail/labels";
import { Banner, Empty, NotUpdatedBanner, OfflineBanner, ReadOnlyBanner } from "../mail/notices";
import type { Row } from "../state/rows";
import { canArchive, INBOX, type View as MailView } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";

/** The app's first screen: the mail, or how to begin when there is none. */
export default function FirstScreen() {
  const stage = useStage();
  const { colors } = useTheme();
  const { t } = useStrings();
  switch (stage) {
    case "welcome":
      return (
        <View style={[styles.fill, { backgroundColor: colors.background }]}>
          <KeptOnly />
          <AddAccount />
        </View>
      );
    case "storageFailed":
      return (
        <View style={[styles.fill, styles.centre, { backgroundColor: colors.background }]}>
          <Empty title={t("phone.storageFailed")} body={t("phone.storageFailedBody")} />
        </View>
      );
    case "starting":
      return <View style={[styles.fill, { backgroundColor: colors.background }]} />;
    case "mail":
      return <ListScreen />;
  }
}

/** Without any account there may still be something that somebody was writing. */
function KeptOnly() {
  const { top } = useSafeAreaInsets();
  const { apart } = useKept();
  return apart.length === 0 ? null : (
    <View style={{ paddingTop: top }}>
      <KeptBanner />
    </View>
  );
}

/** The list, which everything returns to. */
function ListScreen() {
  const { colors } = useTheme();
  const strings = useStrings();
  const { t } = strings;
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const store = useMailStore();
  const act = useAct();
  const account = useActiveAccount();
  const offline = useOffline();
  const trouble = useTrouble(account);
  const resumed = useResumed();
  const state = useMail((current) => current);
  const [overlay, setOverlay] = useState<"menu" | "accounts">();
  const { view, selection, undo, failedAction } = state;
  const sendBar = useSendBar();
  const selected = selection.size > 0;
  const open = useCallback(
    (row: Row) => {
      const { latest, account: key } = row;
      if (latest.keywords?.$draft === true && isInDrafts(latest, store.mailboxes(key))) {
        router.push({ pathname: "/compose", params: { account: key, email: latest.id, intent: "draft" } });
        return;
      }
      router.push({
        pathname: "/conversation",
        params: { account: row.account, email: row.latest.id },
      });
    },
    [router, store],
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
  const together = view.kind === "allInboxes";
  const blocked = !together && trouble !== undefined && (trouble.kind !== "unreachable" || mail === undefined);
  // With every inbox together, those that are missing are named.
  const missing = together
    ? state.accounts.filter(({ ref }) => {
        const kind = state.trouble[ref.signInId]?.kind;
        return kind !== undefined && kind !== "unreachable";
      })
    : [];
  const readOnly = !together && account.readOnly;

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
            onAction={(action) => { act(action, store.selectedRows()); }}
            onClose={() => {
              store.clearSelection();
            }}
          />
        ) : (
          <SearchBar
            account={account}
            ownName={mail?.ownName ?? account.address}
            together={together}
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
        {blocked ? (
          <>
            {/* What waits to be sent waits for this too. */}
            <OutgoingBanners />
            <TroubleView key={account.ref.signInId} account={account} trouble={trouble} />
          </>
        ) : (
          <MailList
            bottomSpace={readOnly ? 12 : foot + 76}
            onOpen={open}
            header={
              <>
                {offline ? <OfflineBanner /> : state.list.error !== undefined && <NotUpdatedBanner />}
                {resumed?.kind === "failed" && (
                  <Banner
                    icon="error"
                    title={t(wordsFor(resumed.problem).title)}
                    body={t(wordsFor(resumed.problem).body)}
                    onPress={() => {
                      go("/accounts/add");
                    }}
                  />
                )}
                {missing.map(({ key, name, address }) => (
                  <Banner
                    key={key}
                    icon="error"
                    title={t("phone.blockedTitle")}
                    body={strings.format("phone.accountNeedsYou", name === address ? address : `${name} (${address})`)}
                    onPress={() => void store.switchAccount(key)}
                  />
                ))}
                <OutgoingBanners />
                <SectionTitle>{viewTitle(view, mail, strings)}</SectionTitle>
              </>
            }
          />
        )}
      </View>
      {readOnly && !blocked && !selected && <ReadOnlyBanner bottom={foot} />}
      {!selected && !blocked && !readOnly && (
        <ComposeButton
          bottom={undo === undefined && !sendBar ? foot : foot + 64}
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

const isInDrafts = (email: Email, mailboxes: readonly Mailbox[]): boolean =>
  mailboxes.some(({ id, role }) => role === "drafts" && email.mailboxIds?.[id] === true);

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
