import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, Switch, View } from "react-native";

import { useStrings } from "../../i18n/useStrings";
import { useActiveAccount, useDemo, useKept, useMail, useMailStore } from "../../mail/MailProvider";
import { useTheme } from "../../theme/ThemeProvider";
import { MARGIN } from "../../theme/tokens";
import { Card, GroupNote, GroupTitle } from "../../ui/Card";
import { CompanyLogo } from "../../ui/CompanyLogo";
import { Dialog } from "../../ui/Dialog";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { SettingRow } from "../../ui/SettingRow";
import { Text } from "../../ui/Text";

/** The two levels of the canon (§3.14): this account, and this phone. */
export default function SettingsScreen() {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const router = useRouter();
  const store = useMailStore();
  const demo = useDemo();
  const kept = useKept();
  const account = useActiveAccount();
  const policy = useMail((state) => (account === undefined ? undefined : state.mail[account.key]?.imagesPolicy));
  const [choosing, setChoosing] = useState(false);
  const [failed, setFailed] = useState(false);
  const arrow = <Icon name="chevron_right" size={20} color="muted" />;

  const empty = async (): Promise<void> => {
    await store.show({ kind: "inbox" });
    while (store.getState().list.more) await store.loadMore();
    await store.act("archive", store.getState().list.rows);
    router.dismissAll();
  };

  return (
    <Screen title={t("phone.settings")} sunk>
      {account !== undefined && (
        <Card>
          <View style={styles.account}>
            <CompanyLogo account={account} size={42} />
            <View style={styles.fill}>
              <Text weight="semibold" color="strong" lines={1}>
                {account.name}
              </Text>
              <Text size="note" color="muted" lines={1}>
                {account.address}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("phone.switch")}: ${t("phone.accounts")}`}
              onPress={() => {
                router.push("/accounts");
              }}
              style={styles.switch}
            >
              <Text size="message" weight="semibold" color="link">
                {t("phone.switch")}
              </Text>
            </Pressable>
          </View>
        </Card>
      )}

      <GroupTitle>{t("phone.demo")}</GroupTitle>
      {!demo.on && (
        <Card>
          <SettingRow
            first
            icon="inbox"
            title={t("phone.seeDemo")}
            end={arrow}
            onPress={() => {
              demo.enter();
              router.dismissAll();
            }}
          />
        </Card>
      )}
      {demo.on && (
      <Card>
        <SettingRow
          first
          icon="cloud_off"
          title={t("phone.demoOffline")}
          end={
            <Switch
              accessibilityLabel={t("phone.demoOffline")}
              value={demo.offline}
              onValueChange={demo.setOffline}
              trackColor={{ true: colors.accent, false: colors.outline }}
              thumbColor="#ffffff"
            />
          }
        />
        <SettingRow icon="archive" title={t("phone.demoEmpty")} onPress={() => void empty()} />
        <SettingRow
          icon="refresh"
          title={t("phone.demoReset")}
          onPress={() => {
            demo.reset();
            router.dismissAll();
          }}
        />
        <SettingRow
          icon="logout"
          title={t("phone.demoLeave")}
          onPress={() => {
            demo.leave();
            router.dismissAll();
          }}
        />
      </Card>
      )}
      {demo.on && <GroupNote>{t("phone.demoBody")}</GroupNote>}

      <GroupTitle>{t("phone.thisAccount")}</GroupTitle>
      <Card>
        <SettingRow first icon="notifications" title={t("phone.set.notifications")} value={t("mailbox.inbox")} />
        <SettingRow
          icon="signature"
          title={t("phone.set.signature")}
          end={arrow}
          onPress={() => {
            router.push("/settings/signature");
          }}
        />
        <SettingRow icon="cloud_download" title={t("phone.set.offline")} value={format("phone.set.offlineDays", 90)} />
        <SettingRow
          icon="image"
          title={t("phone.set.images")}
          value={t(policy === "ask" ? "phone.set.imagesAsk" : "phone.set.imagesAlways")}
          onPress={
            policy === undefined
              ? undefined
              : () => {
                  setChoosing(true);
                }
          }
        />
        <SettingRow icon="devices" title={t("phone.set.devices")} />
      </Card>
      {failed && <GroupNote>{t("phone.set.failed")}</GroupNote>}
      <Dialog
        open={choosing}
        onClose={() => {
          setChoosing(false);
        }}
        from="bottom"
      >
        <GroupTitle>{t("phone.set.images")}</GroupTitle>
        <Card>
          {(["always", "ask"] as const).map((option, index) => (
            <SettingRow
              key={option}
              first={index === 0}
              icon={option === "always" ? "image" : "hide_image"}
              title={t(option === "always" ? "phone.set.imagesAlways" : "phone.set.imagesAsk")}
              chosen={policy === option}
              onPress={() => {
                setChoosing(false);
                if (account === undefined) return;
                void store.setImagesPolicy(account.key, option).then((saved) => {
                  setFailed(!saved);
                });
              }}
            />
          ))}
        </Card>
        <GroupNote>{t("phone.set.imagesBody")}</GroupNote>
      </Dialog>
      <GroupTitle>{t("phone.thisPhone")}</GroupTitle>
      <Card>
        <SettingRow first icon="swipe" title={t("phone.set.swipe")} value={t("action.archive")} />
        <SettingRow icon="dark_mode" title={t("phone.set.theme")} value={t("phone.set.themeSystem")} />
        <SettingRow icon="forum" title={t("phone.set.threads")} />
      </Card>
      <GroupNote>{t("phone.set.later")}</GroupNote>
      <GroupNote>{t("phone.set.onComputer")}</GroupNote>

      <View style={styles.about}>
        <Card>
          {kept.apart.length > 0 && (
            <SettingRow
              first
              icon="draft"
              title={t("phone.kept.screen")}
              end={arrow}
              onPress={() => {
                router.push("/settings/apart");
              }}
            />
          )}
          <SettingRow
            first={kept.apart.length === 0}
            icon="license"
            title={t("phone.about")}
            end={arrow}
            onPress={() => {
              router.push("/settings/about");
            }}
          />
        </Card>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  account: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 70, paddingLeft: MARGIN, paddingVertical: 8 },
  fill: { flex: 1, minWidth: 0 },
  switch: { minHeight: 48, justifyContent: "center", paddingHorizontal: MARGIN },
  about: { marginTop: 24 },
});
