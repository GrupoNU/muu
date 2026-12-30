import { labelColor } from "@muu/core/mail/labelPalette";
import { labelStateFor, toggleTargetFor } from "@muu/core/mail/labels";
import { moveTargets } from "@muu/core/mail/moveTargets";
import { snoozePresets, toUntilString, type SnoozePresetId } from "@muu/core/mail/snoozePresets";
import type { Email, Mailbox } from "@muu/core/mail/types";
import { useCallback, useState, type ReactNode } from "react";
import { Alert, Pressable, StyleSheet, View } from "react-native";

import { nativeWrite } from "../../modules/muu-write";
import { useStrings } from "../i18n/useStrings";
import type { AccountKey } from "../state/accounts";
import type { Action } from "../state/mailStore";
import type { Row } from "../state/rows";
import { byRole, mailboxOf } from "../state/view";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";
import { formatMailbox } from "./labels";
import { useMail, useMailStore } from "./MailProvider";
import { formatWake, VERBS, verbsFor, type RowVerb } from "./verbs";

type Page = "more" | "move" | "labels" | "snooze";

interface Asked {
  readonly page: Page;
  /** As they were when it was asked: what arrives while the sheet is open is not in it. */
  readonly rows: readonly Row[];
  readonly onLeave?: (() => void) | undefined;
  readonly title?: string | undefined;
  readonly extra?: ReactNode;
}

export interface Triage {
  /** `onLeave` runs just before the conversations leave their list, if they do. */
  readonly run: (verb: RowVerb, rows: readonly Row[], onLeave?: () => void) => void;
  /** Every verb there is for these. */
  readonly more: (rows: readonly Row[], options?: Omit<Asked, "page" | "rows">) => void;
  /** One message, and not the rest of its conversation. */
  readonly deleteMessage: (account: AccountKey, email: Email, onLeave?: () => void) => void;
  readonly close: () => void;
  readonly sheet: ReactNode;
}

const STAYS: ReadonlySet<string> = new Set(["star", "unstar", "markRead", "label", "unmute"]);

/**
 * Everything that can be done to conversations, for every screen that has some.
 * To erase what is in Trash it asks first: that cannot be undone, and everywhere
 * else the same button can.
 */
export function useTriage(): Triage {
  const store = useMailStore();
  const { t, format } = useStrings();
  const [asked, setAsked] = useState<Asked>();
  const close = useCallback(() => {
    setAsked(undefined);
  }, []);

  /** Does it, or asks first when it erases that many messages. */
  const askFirst = useCallback(
    (erased: number, go: () => void) => {
      if (erased === 0) {
        go();
        return;
      }
      // Android cuts a long title, and the end of this one is what matters.
      Alert.alert(t("action.deleteForever"), format("action.confirmDeleteForever", erased), [
        { text: t("action.cancel"), style: "cancel" },
        { text: t("action.confirm"), style: "destructive", onPress: go },
      ]);
    },
    [t, format],
  );
  const act = useCallback(
    (action: Action, rows: readonly Row[], onLeave?: () => void) => {
      askFirst(action === "delete" ? store.erases(rows) : 0, () => {
        if (!STAYS.has(typeof action === "string" ? action : action.kind)) onLeave?.();
        void store.act(action, rows);
      });
    },
    [store, askFirst],
  );
  const deleteMessage = useCallback<Triage["deleteMessage"]>(
    (account, email, onLeave) => {
      const trash = byRole(store.mailboxes(account), "trash")?.id ?? "";
      askFirst(email.mailboxIds?.[trash] === true ? 1 : 0, () => {
        onLeave?.();
        void store.deleteMessage(account, email);
      });
    },
    [store, askFirst],
  );
  const run = useCallback<Triage["run"]>(
    (verb, rows, onLeave) => {
      if (rows.length === 0) return;
      if (verb === "move" || verb === "labels" || verb === "snooze") setAsked({ page: verb, rows, onLeave });
      else {
        setAsked(undefined);
        act(verb, rows, onLeave);
      }
    },
    [act],
  );
  const more = useCallback<Triage["more"]>((rows, options) => {
    if (rows.length > 0) setAsked({ page: "more", rows, ...options });
  }, []);

  const choose = (action: Action): void => {
    if (asked === undefined) return;
    close();
    act(action, asked.rows, asked.onLeave);
  };
  const sheet = (
    <Dialog open={asked !== undefined} onClose={close} from="bottom">
      {asked !== undefined && <Sheet asked={asked} onVerb={(verb) => { run(verb, asked.rows, asked.onLeave); }} onChoose={choose} />}
    </Dialog>
  );
  return { run, more, deleteMessage, close, sheet };
}

function Sheet({ asked, onVerb, onChoose }: { readonly asked: Asked; readonly onVerb: (verb: RowVerb) => void; readonly onChoose: (action: Action) => void }) {
  const { colors } = useTheme();
  const { rows } = asked;
  return (
    <>
      <View style={[styles.grab, { backgroundColor: colors.outline }]} />
      {asked.page === "more" ? (
        <MorePage asked={asked} onVerb={onVerb} />
      ) : asked.page === "move" ? (
        <MovePage rows={rows} onChoose={onChoose} />
      ) : asked.page === "labels" ? (
        <LabelsPage rows={rows} onChoose={onChoose} />
      ) : (
        <SnoozePage rows={rows} onChoose={onChoose} />
      )}
    </>
  );
}

function Title({ children }: { readonly children: string }) {
  return (
    <Text accessibilityRole="header" size="bar" weight="semibold" color="strong" style={styles.heading}>
      {children}
    </Text>
  );
}

function Group({ children }: { readonly children: ReactNode }) {
  const { colors } = useTheme();
  return <View style={[styles.card, { backgroundColor: colors.raised }]}>{children}</View>;
}

/** In the bar already, or a tap away. */
const IN_SIGHT: ReadonlySet<RowVerb> = new Set(["archive", "delete", "markRead", "markUnread"]);
const LAST: ReadonlySet<RowVerb> = new Set(["spam", "notSpam"]);

function MorePage({ asked: { rows, title, extra }, onVerb }: { readonly asked: Asked; readonly onVerb: (verb: RowVerb) => void }) {
  const { t } = useStrings();
  const store = useMailStore();
  const verbs = verbsFor(store, rows).filter((verb) => !IN_SIGHT.has(verb));
  const group = (some: readonly RowVerb[]): ReactNode =>
    some.length > 0 && (
      <Group>
        {some.map((verb, index) => (
          <SettingRow key={verb} first={index === 0} icon={VERBS[verb].icon} iconColor="text" title={t(VERBS[verb].label)} onPress={() => { onVerb(verb); }} />
        ))}
      </Group>
    );
  return (
    <>
      {title !== undefined && (
        <Text size="small" weight="medium" color="muted" lines={1} style={styles.title}>
          {title}
        </Text>
      )}
      {group(verbs.filter((verb) => !LAST.has(verb)))}
      {group(verbs.filter((verb) => LAST.has(verb)))}
      {extra !== undefined && <Group>{extra}</Group>}
    </>
  );
}

const FOLDER_ICONS: Partial<Record<NonNullable<Mailbox["role"]>, IconName>> = { inbox: "inbox", archive: "archive", trash: "delete", junk: "report" };

function MovePage({ rows, onChoose }: { readonly rows: readonly Row[]; readonly onChoose: (action: Action) => void }) {
  const strings = useStrings();
  const mail = useMail((state) => (rows[0] === undefined ? undefined : state.mail[rows[0].account]));
  const view = useMail((state) => state.view);
  if (mail === undefined) return null;
  const targets = moveTargets(mail.mailboxes, {
    shown: mailboxOf(view, mail.mailboxes)?.id,
    snoozedName: mail.snoozeMailboxName,
    visibility: mail.folderVisibility,
  });
  return (
    <>
      <Title>{strings.t("action.move")}</Title>
      <Group>
        {targets.map(({ mailbox, depth }, index) => (
          <View key={mailbox.id} style={{ paddingLeft: Math.min(depth, 4) * 20 }}>
            <SettingRow
              first={index === 0}
              icon={(mailbox.role === null ? undefined : FOLDER_ICONS[mailbox.role]) ?? "folder"}
              iconColor="text"
              title={formatMailbox(mailbox, strings)}
              onPress={() => { onChoose({ kind: "move", to: mailbox.id }); }}
            />
          </View>
        ))}
      </Group>
    </>
  );
}

function LabelsPage({ rows, onChoose }: { readonly rows: readonly Row[]; readonly onChoose: (action: Action) => void }) {
  const { colors, scheme } = useTheme();
  const { t } = useStrings();
  const labels = useMail((state) => (rows[0] === undefined ? undefined : state.mail[rows[0].account]?.labels)) ?? [];
  const [changed, setChanged] = useState<Readonly<Record<string, boolean>>>({});
  // A conversation has a label when a message of it does, as on the list.
  const worn = rows.map((row) => Object.assign({}, ...row.messages.map(({ keywords }) => Object.fromEntries(Object.entries(keywords ?? {}).filter(([, on]) => on)))) as Record<string, boolean>);
  return (
    <>
      <Title>{t("label.labelAs")}</Title>
      {labels.length > 0 && (
        <Group>
          {labels.map(({ keyword, name, colorId }, index) => {
            const before = labelStateFor(keyword, worn);
            const now = changed[keyword] === undefined ? before : changed[keyword] ? "all" : "none";
            const chip = labelColor(colorId);
            return (
              <Pressable
                key={keyword}
                accessibilityRole="checkbox"
                accessibilityLabel={name}
                accessibilityState={{ checked: now === "some" ? "mixed" : now === "all" }}
                android_ripple={{ color: colors.line }}
                onPress={() => { setChanged({ ...changed, [keyword]: toggleTargetFor(now) }); }}
                style={[styles.label, { borderTopColor: index === 0 ? "transparent" : colors.line }]}
              >
                <View style={[styles.dot, { backgroundColor: scheme === "dark" ? chip.dark : chip.light, borderColor: scheme === "dark" ? chip.darkText : chip.lightText }]} />
                <Text color="strong" lines={1} style={styles.fill}>
                  {name}
                </Text>
                <View style={[styles.box, { borderColor: now === "none" ? colors.muted : colors.accent }, now !== "none" && { backgroundColor: colors.accent }]}>
                  {now === "all" && <Icon name="check" size={18} color="onAccent" />}
                  {now === "some" && <View style={[styles.dash, { backgroundColor: colors.onAccent }]} />}
                </View>
              </Pressable>
            );
          })}
        </Group>
      )}
      <Text size="note" color="muted" style={styles.note}>
        {labels.length === 0 ? `${t("label.none")}. ${t("phone.labelsElsewhere")}` : t("phone.labelsElsewhere")}
      </Text>
      {labels.length > 0 && (
        <View style={styles.apply}>
          <Button label={t("phone.applyLabels")} disabled={Object.keys(changed).length === 0} onPress={() => { onChoose({ kind: "label", set: changed }); }} />
        </View>
      )}
    </>
  );
}

const isPast = (at: Date): boolean => at.getTime() <= Date.now();

const SNOOZE_ICONS: Readonly<Record<SnoozePresetId, IconName>> = { laterToday: "schedule", tomorrow: "light_mode", thisWeekend: "partly_cloudy_day", nextWeek: "event" };

function SnoozePage({ rows, onChoose }: { readonly rows: readonly Row[]; readonly onChoose: (action: Action) => void }) {
  const { t, region } = useStrings();
  const store = useMailStore();
  const [now] = useState(() => new Date());
  const [late, setLate] = useState(false);
  const presets = snoozePresets(now);
  const choose = (at: Date): void => {
    // The sheet may have been open for a long time.
    if (isPast(at)) setLate(true);
    else onChoose({ kind: "snooze", until: toUntilString(at) });
  };
  const pick = async (): Promise<void> => {
    const moment = await nativeWrite?.pickMoment((presets[0]?.at ?? now).getTime()).catch(() => null);
    if (moment != null) choose(new Date(moment));
  };
  return (
    <>
      <Title>{t("snooze.menuLabel")}</Title>
      <Group>
        {presets.map(({ id, labelKey, at }, index) => (
          <SettingRow key={id} first={index === 0} icon={SNOOZE_ICONS[id]} iconColor="text" title={t(labelKey)} value={formatWake(at, region, now)} onPress={() => { choose(at); }} />
        ))}
      </Group>
      {(nativeWrite !== undefined || rows.some((row) => store.can("wake", row))) && (
        <Group>
          {nativeWrite !== undefined && <SettingRow first icon="calendar_month" iconColor="text" title={t("snooze.pickDate")} onPress={() => void pick()} />}
          {rows.some((row) => store.can("wake", row)) && (
            <SettingRow first={nativeWrite === undefined} icon="inbox" iconColor="text" title={t("snooze.unsnooze")} onPress={() => { onChoose("wake"); }} />
          )}
        </Group>
      )}
      {late && (
        <Text accessibilityLiveRegion="polite" size="note" color="danger" style={styles.note}>
          {t("snooze.pickDateInvalid")}
        </Text>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  grab: { width: 36, height: 4, borderRadius: 2, alignSelf: "center", marginTop: 10, marginBottom: 18 },
  title: { paddingHorizontal: 36, paddingBottom: 12 },
  heading: { paddingHorizontal: 36, paddingBottom: 14 },
  card: { borderRadius: 22, marginHorizontal: 16, marginBottom: 10, overflow: "hidden" },
  label: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 52, paddingHorizontal: 18, borderTopWidth: 1 },
  dot: { width: 16, height: 16, borderRadius: 5, borderWidth: 1.5, marginHorizontal: 4 },
  box: { width: 22, height: 22, borderRadius: 5, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  dash: { width: 10, height: 2 },
  note: { paddingHorizontal: 36, paddingVertical: 8 },
  apply: { marginHorizontal: 16, marginTop: 6 },
});
