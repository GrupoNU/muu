import { AUTO_ADVANCE, DENSITIES, THEMES, UNDO_SEND_SECONDS, type Density, type Theme } from "@muu/core/mail/prefs";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, Switch, View } from "react-native";

import { nativeKeys } from "../../../modules/muu-keys";
import { useStrings } from "../../i18n/useStrings";
import { useActiveAccount, useDemo, useKept, useMail, useMailStore, usePhoneSettings, usePhoneSettingsStore } from "../../mail/MailProvider";
import { VERBS, type RowVerb } from "../../mail/verbs";
import type { MailStore } from "../../state/mailStore";
import { swipeOf, SWIPES, type Side, type Swipe } from "../../settings/phoneSettings";
import { useTheme } from "../../theme/ThemeProvider";
import { MARGIN } from "../../theme/tokens";
import { Card, GroupNote, GroupTitle } from "../../ui/Card";
import { CompanyLogo } from "../../ui/CompanyLogo";
import { Dialog } from "../../ui/Dialog";
import { Icon } from "../../ui/Icon";
import type { IconName } from "../../ui/iconPaths";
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
  const advance = useMail((state) => (account === undefined ? undefined : state.mail[account.key]?.autoAdvance));
  const undo = useMail((state) => (account === undefined ? undefined : state.mail[account.key]?.undoSeconds));
  const onPhone = usePhoneSettingsStore();
  const phone = usePhoneSettings();
  const [choosing, setChoosing] = useState<"images" | "advance" | "undo" | "removal" | "theme" | "density" | Side>();
  const [failed, setFailed] = useState(false);
  /** Of each row that shows how the app will be, and does nothing today. */
  const later = t("phone.set.later");
  const copy = useMail(() => (account === undefined ? undefined : store.copyOf(account.key)));
  const arrow = <Icon name="chevron_right" size={20} color="muted" />;

  const close = (): void => {
    setChoosing(undefined);
  };
  const prefer = (change: Parameters<typeof store.setPreference>[1]): void => {
    close();
    if (account === undefined) return;
    void store.setPreference(account.key, change).then((saved) => {
      setFailed(!saved);
    });
  };
  const swipeOption = <S extends Swipe>(id: S): Option<S> => {
    if (id === "none") return { id, icon: "close", title: t("phone.set.swipeNone") };
    if (id === "read") return { id, icon: "mark_email_read", title: t("phone.set.swipeRead") };
    const { icon, label } = VERBS[id as RowVerb];
    return { id, icon, title: t(label) };
  };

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
        <SettingRow
          first
          icon="notifications"
          title={t("phone.set.notifications")}
          end={arrow}
          onPress={() => {
            router.push("/settings/notifications");
          }}
        />
        <SettingRow
          icon="signature"
          title={t("phone.set.signature")}
          end={arrow}
          onPress={() => {
            router.push("/settings/signature");
          }}
        />
        <SettingRow
          icon="history"
          title={t("settings.undoSend.label")}
          {...(undo === undefined ? {} : { value: format("settings.undoSend.seconds", undo), onPress: () => { setChoosing("undo"); } })}
        />
        <SettingRow icon="cloud_download" title={t("phone.set.offline")} {...(copy === undefined ? {} : { body: t(COPY_WORDS[copy]) })} />
        <SettingRow
          icon="image"
          title={t("phone.set.images")}
          value={t(policy === "ask" ? "phone.set.imagesAsk" : "phone.set.imagesAlways")}
          onPress={policy === undefined ? undefined : () => { setChoosing("images"); }}
        />
        <SettingRow
          icon="forward"
          title={t("phone.set.advance")}
          {...(advance === undefined ? {} : { value: t(`settings.autoAdvance.${advance}`), onPress: () => { setChoosing("advance"); } })}
        />
        {/* Where the app hears no keys, it does not promise what they do. */}
        {nativeKeys !== undefined && (
          <SettingRow
            icon="keyboard"
            title={t("settings.keyboard.label")}
            end={arrow}
            onPress={() => {
              router.push("/settings/keyboard");
            }}
          />
        )}
        <SettingRow icon="devices" title={t("phone.set.devices")} body={t("phone.set.devicesBody")} />
      </Card>
      {failed && <GroupNote>{t("phone.set.failed")}</GroupNote>}
      <Dialog open={choosing !== undefined} onClose={close} from="bottom">
        {choosing === "images" ? (
          <Options
            title={t("phone.set.images")}
            note={t("phone.set.imagesBody")}
            options={[
              { id: "always", icon: "image", title: t("phone.set.imagesAlways") },
              { id: "ask", icon: "hide_image", title: t("phone.set.imagesAsk") },
            ]}
            chosen={policy}
            onChoose={(imagesPolicy) => { prefer({ imagesPolicy }); }}
          />
        ) : choosing === "advance" ? (
          <Options
            title={t("phone.set.advance")}
            options={AUTO_ADVANCE.map((id) => ({ id, icon: id === "list" ? "inbox" : "draft", title: t(`settings.autoAdvance.${id}`) }))}
            chosen={advance}
            onChoose={(autoAdvance) => { prefer({ autoAdvance }); }}
          />
        ) : choosing === "undo" ? (
          <Options
            title={t("settings.undoSend.label")}
            note={t("phone.set.undoBody")}
            options={UNDO_SEND_SECONDS.map((id) => ({ id, icon: "history", title: format("settings.undoSend.seconds", id) }))}
            chosen={UNDO_SEND_SECONDS.find((one) => one === undo)}
            onChoose={(undoSendSeconds) => { prefer({ undoSendSeconds }); }}
          />
        ) : choosing === "theme" ? (
          <Options
            title={t("phone.set.theme")}
            options={THEMES.map((id) => ({ id, icon: THEME_WORDS[id].icon, title: t(THEME_WORDS[id].title) })).reverse()}
            chosen={phone.theme}
            onChoose={(theme) => { close(); onPhone.change({ theme }); }}
          />
        ) : choosing === "density" ? (
          <Options
            title={t("settings.density.label")}
            options={DENSITIES.map((id) => ({ id, icon: "inbox", title: t(`settings.density.${id}`), body: t(DENSITY_WORDS[id]) }))}
            chosen={phone.density}
            onChoose={(density) => { close(); onPhone.change({ density }); }}
          />
        ) : choosing === "removal" ? (
          <Options
            title={t("phone.set.removal")}
            note={t("phone.set.removalBody")}
            options={(["archive", "delete"] as const).map(swipeOption)}
            chosen={phone.removal}
            onChoose={(removal) => { close(); onPhone.change({ removal }); }}
          />
        ) : choosing !== undefined ? (
          <Options
            title={t(choosing === "right" ? "phone.set.swipeRight" : "phone.set.swipeLeft")}
            options={SWIPES.map(swipeOption)}
            chosen={swipeOf(phone, choosing)}
            onChoose={(swipe) => { close(); onPhone.setSwipe(choosing, swipe); }}
          />
        ) : null}
      </Dialog>
      <GroupTitle>{t("phone.thisPhone")}</GroupTitle>
      <Card>
        <SettingRow first icon="archive" title={t("phone.set.removal")} value={swipeOption(phone.removal).title} onPress={() => { setChoosing("removal"); }} />
        <SettingRow icon="swipe" title={t("phone.set.swipeRight")} value={swipeOption(swipeOf(phone, "right")).title} onPress={() => { setChoosing("right"); }} />
        <SettingRow icon="swipe" title={t("phone.set.swipeLeft")} value={swipeOption(swipeOf(phone, "left")).title} onPress={() => { setChoosing("left"); }} />
        <SettingRow icon="dark_mode" title={t("phone.set.theme")} value={t(THEME_WORDS[phone.theme].title)} onPress={() => { setChoosing("theme"); }} />
        <SettingRow icon="menu" title={t("settings.density.label")} value={t(`settings.density.${phone.density}`)} onPress={() => { setChoosing("density"); }} />
        <SettingRow icon="forum" title={t("phone.set.threads")} body={later} />
      </Card>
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

const COPY_WORDS = {
  kept: "phone.set.offlineKept",
  filling: "phone.set.offlineFilling",
  refilling: "phone.copy.refillingBody",
  full: "phone.copy.fullBody",
  failing: "phone.copy.failing",
  none: "phone.set.offlineNone",
} as const satisfies Record<ReturnType<MailStore["copyOf"]>, string>;

const THEME_WORDS = {
  light: { icon: "light_mode", title: "phone.set.themeLight" },
  dark: { icon: "dark_mode", title: "phone.set.themeDark" },
  system: { icon: "devices", title: "phone.set.themeSystem" },
} as const satisfies Record<Theme, object>;

const DENSITY_WORDS = {
  default: "phone.set.densityDefault",
  comfortable: "phone.set.densityComfortable",
  compact: "phone.set.densityCompact",
} as const satisfies Record<Density, string>;

interface Option<T extends string | number> {
  readonly id: T;
  readonly icon: IconName;
  readonly title: string;
  readonly body?: string;
}

function Options<T extends string | number>({
  title,
  note,
  options,
  chosen,
  onChoose,
}: {
  readonly title: string;
  readonly note?: string;
  readonly options: readonly Option<T>[];
  readonly chosen: T | undefined;
  readonly onChoose: (id: T) => void;
}) {
  return (
    <>
      <GroupTitle>{title}</GroupTitle>
      <Card>
        {options.map((option, index) => (
          <SettingRow key={option.id} first={index === 0} icon={option.icon} title={option.title} {...(option.body === undefined ? {} : { body: option.body })} chosen={chosen === option.id} onPress={() => { onChoose(option.id); }} />
        ))}
      </Card>
      {note !== undefined && <GroupNote>{note}</GroupNote>}
    </>
  );
}

const styles = StyleSheet.create({
  account: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 70, paddingLeft: MARGIN, paddingVertical: 8 },
  fill: { flex: 1, minWidth: 0 },
  switch: { minHeight: 48, justifyContent: "center", paddingHorizontal: MARGIN },
  about: { marginTop: 24 },
});
