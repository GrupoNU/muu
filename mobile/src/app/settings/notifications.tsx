import { formatDate } from "@muu/core/mail/format";
import { useEffect } from "react";
import { AppState, Platform, Switch } from "react-native";

import { useStrings } from "../../i18n/useStrings";
import { formatMailbox } from "../../mail/labels";
import { useActiveAccount, useMail, useNotices, useSignIns } from "../../mail/MailProvider";
import type { NoticeStatus } from "../../push/pusher";
import { usePusher } from "../../push/usePusher";
import { snoozedFolder } from "../../state/mailStore";
import { useTheme } from "../../theme/ThemeProvider";
import { Card, GroupNote, GroupTitle } from "../../ui/Card";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { SettingRow } from "../../ui/SettingRow";

/** The server says nothing of these, whatever it is asked (docs/specs/L2-push.md §7.2, S-3). */
const SILENT: ReadonlySet<string | null> = new Set(["junk", "trash", "drafts", "sent"]);

const NOTES: Partial<Record<NoticeStatus, "phone.notices.noPush" | "phone.notices.failed" | "phone.notices.starting">> = {
  noPush: "phone.notices.noPush",
  failed: "phone.notices.failed",
  starting: "phone.notices.starting",
};

/** Of one account: all the new mail or none, and of which folders. The sound is the phone's own to set. */
export default function NotificationsScreen() {
  const { colors } = useTheme();
  const strings = useStrings();
  const { t } = strings;
  const account = useActiveAccount();
  const mail = useMail((state) => (account === undefined ? undefined : state.mail[account.key]));
  const { pusher, state } = usePusher();
  const native = useSignIns()?.notices;
  const notices = useNotices();
  // The person may be back from the settings of the phone.
  useEffect(() => {
    const heard = AppState.addEventListener("change", (now) => {
      if (now === "active") void notices?.tend();
    });
    return () => {
      heard.remove();
    };
  }, [notices]);

  const title = t("phone.set.notifications");
  if (pusher === undefined || state === undefined || state.obstacle !== undefined) {
    return (
      <Screen sunk title={title}>
        <GroupNote>{t(state?.obstacle === "play-services" ? "phone.notices.playServices" : "phone.notices.none")}</GroupNote>
      </Screen>
    );
  }
  const isOn = state.answer === "yes" && state.isAllowed;
  const allow = (): void => {
    void pusher.enable().then((isAllowed) => {
      // The system does not ask any more: there it is changed by hand.
      if (!isAllowed) native?.openSettings();
    });
  };
  const inbox = mail?.mailboxes.find(({ role }) => role === "inbox")?.id;
  const chosen = account === undefined ? [] : (state.folders[account.key] ?? (inbox === undefined ? [] : [inbox]));
  const choose = (folders: readonly string[]): void => {
    if (account !== undefined) void pusher.choose(account.key, folders);
  };
  const snoozed = mail === undefined ? undefined : snoozedFolder(mail)?.id;
  const folders = (mail?.mailboxes ?? []).filter(({ id, role }) => !SILENT.has(role) && id !== snoozed).sort((a, b) => Number(b.id === inbox) - Number(a.id === inbox));
  const toggle = (label: string, value: boolean, onChange: (value: boolean) => void) => (
    <Switch accessibilityLabel={label} value={value} onValueChange={onChange} trackColor={{ true: colors.accent, false: colors.outline }} thumbColor="#ffffff" />
  );
  const note = account === undefined || !isOn ? undefined : NOTES[state.status[account.key] ?? "off"];

  return (
    <Screen sunk title={title}>
      {!isOn ? (
        <>
          <Card>
            <SettingRow
              first
              icon="notifications_off"
              title={t("phone.notices.allow")}
              {...(state.answer === "yes" ? { body: t("phone.notices.allowBody") } : {})}
              end={<Icon name="chevron_right" size={20} color="muted" />}
              onPress={allow}
            />
          </Card>
          <GroupNote>{t("phone.notices.askBody")}</GroupNote>
        </>
      ) : (
        <>
          <GroupTitle>{account?.address ?? t("phone.thisAccount")}</GroupTitle>
          <Card>
            <SettingRow
              first
              icon="notifications"
              title={t("phone.notices.mail")}
              end={toggle(t("phone.notices.mail"), chosen.length > 0, (on) => { choose(on && inbox !== undefined ? [inbox] : []); })}
            />
          </Card>
          {note !== undefined && <GroupNote>{t(note)}</GroupNote>}
          {state.stopsAt !== undefined && <GroupNote>{strings.format("phone.notices.stops", formatDate(new Date(state.stopsAt), strings.region, { day: "numeric", month: "long" }))}</GroupNote>}
          {chosen.length > 0 && (
            <>
              <GroupTitle>{t("phone.notices.folders")}</GroupTitle>
              <Card>
                {folders.map((folder, index) => {
                  const name = formatMailbox(folder, strings);
                  return (
                    <SettingRow
                      key={folder.id}
                      first={index === 0}
                      icon={folder.id === inbox ? "inbox" : "folder"}
                      title={name}
                      end={toggle(name, chosen.includes(folder.id), (on) => { choose(on ? [...chosen, folder.id] : chosen.filter((id) => id !== folder.id)); })}
                    />
                  );
                })}
              </Card>
              <GroupNote>{t("phone.notices.foldersBody")}</GroupNote>
            </>
          )}
          <GroupTitle>{t("phone.thisPhone")}</GroupTitle>
          <Card>
            <SettingRow first icon="settings" title={t("phone.notices.system")} body={t(Platform.OS === "ios" ? "phone.notices.systemBodyIphone" : "phone.notices.systemBody")} onPress={() => native?.openSettings()} />
          </Card>
        </>
      )}
    </Screen>
  );
}
