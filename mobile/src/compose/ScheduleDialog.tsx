import { schedulePresets, withinDelayHorizon, type SchedulePresetId } from "@muu/core/mail/scheduled";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { nativeWrite } from "../../modules/muu-write";
import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";
import type { ClockGap } from "./writing";

const ICONS: Readonly<Record<SchedulePresetId, IconName>> = {
  thisAfternoon: "partly_cloudy_day",
  tomorrowMorning: "light_mode",
  mondayMorning: "event",
};
const DAY_S = 24 * 60 * 60;

/** "jue 8:00": the day and the hour, in the person's own clock. */
export const formatMoment = (moment: Date, region: string): string =>
  new Intl.DateTimeFormat(region, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(moment);

/** With the date, for a moment that may be weeks away. */
export const formatDay = (moment: Date, region: string): string =>
  new Intl.DateTimeFormat(region, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(moment);

function problemWith(moment: Date, farthest: number): "past" | "far" | undefined {
  const now = Date.now();
  if (withinDelayHorizon(moment, now, farthest)) return undefined;
  return moment.getTime() <= now ? "past" : "far";
}

export interface ScheduleDialogProps {
  readonly open: boolean;
  /** How far ahead the server takes one, in seconds. */
  readonly farthest: number;
  /** Whether the clock on which the date is about to be chosen is right. */
  readonly clockGap: () => Promise<ClockGap | undefined>;
  readonly onClose: () => void;
  /** UTC. */
  readonly onChoose: (sendAt: string) => void;
}

export function ScheduleDialog({ open, farthest, clockGap, onClose, onChoose }: ScheduleDialogProps) {
  const { colors } = useTheme();
  const { t, format, region } = useStrings();
  const [problem, setProblem] = useState<string>();
  const [now] = useState(() => new Date());
  const [gap, setGap] = useState<ClockGap>();
  useEffect(() => {
    if (!open) return undefined;
    let here = true;
    clockGap()
      // Asked again before the message goes: here it only saves writing a date in vain.
      .catch(() => undefined)
      .then((found) => {
        if (here) setGap(found);
      }, () => undefined);
    return () => { here = false; };
  }, [open, clockGap]);
  const said = gap === undefined ? problem : format("phone.write.clockOff", formatMoment(gap.here, region), formatMoment(gap.there, region));
  const presets = schedulePresets(open ? new Date() : now);
  const choose = (moment: Date): void => {
    if (gap !== undefined) return;
    const wrong = problemWith(moment, farthest);
    if (wrong !== undefined) {
      setProblem(wrong === "past" ? t("schedule.pickDateInvalid") : format("schedule.tooFarAhead", Math.floor(farthest / DAY_S)));
      return;
    }
    setProblem(undefined);
    onClose();
    onChoose(moment.toISOString());
  };
  const pick = async (): Promise<void> => {
    const start = presets[0]?.at ?? new Date();
    const moment = await nativeWrite?.pickMoment(start.getTime()).catch(() => null);
    if (moment != null) choose(new Date(moment));
  };
  return (
    <Dialog open={open} onClose={onClose} from="middle">
      <View style={styles.head}>
        <Text accessibilityRole="header" size="bar" weight="semibold" color="strong">
          {t("schedule.action")}
        </Text>
        <Text size="small" color="muted">
          {t("phone.scheduledBody")}
        </Text>
      </View>
      {presets.map(({ id, labelKey, at }) => (
        <Choice key={id} icon={ICONS[id]} label={t(labelKey)} when={formatMoment(at, region)} onPress={() => { choose(at); }} />
      ))}
      {nativeWrite !== undefined && (
        <View style={[styles.own, { borderTopColor: colors.line }]}>
          <Choice icon="calendar_month" label={t("schedule.pickDate")} onPress={() => void pick()} />
        </View>
      )}
      {said !== undefined && (
        <Text accessibilityLiveRegion="polite" size="note" color="danger" style={styles.problem}>
          {said}
        </Text>
      )}
    </Dialog>
  );
}

function Choice({ icon, label, when, onPress }: { readonly icon: IconName; readonly label: string; readonly when?: string; readonly onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={when === undefined ? label : `${label}, ${when}`}
      android_ripple={{ color: colors.line }}
      onPress={onPress}
      style={styles.choice}
    >
      <Icon name={icon} />
      <Text color="strong" style={styles.fill}>
        {label}
      </Text>
      {when !== undefined && (
        <Text size="small" color="muted">
          {when}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  head: { paddingHorizontal: 24, paddingTop: 24, paddingBottom: 10, gap: 4 },
  choice: { flexDirection: "row", alignItems: "center", gap: 16, minHeight: 56, paddingHorizontal: 24, paddingVertical: 6 },
  own: { borderTopWidth: 1, marginTop: 6, paddingVertical: 8 },
  problem: { paddingHorizontal: 24, paddingBottom: 18 },
});
