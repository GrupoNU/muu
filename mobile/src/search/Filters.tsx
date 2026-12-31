import { useRef, useState, type ComponentRef } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import { useStrings, type Translator } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Card } from "../ui/Card";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";
import { DAY_CHOICES, filtersOf, withDays, type Filter, type FilterValue } from "./searchFilters";

export interface FiltersProps {
  readonly text: string;
  readonly hasLabels: boolean;
  /** An operator that needs its value: it goes to the box, and the person goes on. */
  readonly onWrite: (text: string) => void;
  readonly onRun: (text: string) => void;
}

const DAYS = { 7: "search.chip.last7", 30: "search.chip.last30", 90: "search.chip.last90", 365: "phone.search.lastYear" } as const;

/** The filters, in one line under the box. */
export function Filters({ text, hasLabels, onWrite, onRun }: FiltersProps) {
  const strings = useStrings();
  const { t, format } = strings;
  const { colors } = useTheme();
  const [asking, setAsking] = useState(false);
  const line = useRef<ComponentRef<typeof ScrollView>>(null);
  const filters = filtersOf(text, hasLabels);
  if (filters.length === 0) return null;
  // One that is on goes first, and has to be seen.
  const go = (next: string): void => {
    line.current?.scrollTo({ x: 0 });
    onRun(next);
  };
  const press = ({ value, without, tap }: Filter): void => {
    if (value !== undefined) go(without);
    else if (tap.kind === "run") go(tap.text);
    else if (tap.kind === "write") onWrite(tap.text);
    else setAsking(true);
  };
  return (
    <View>
      <ScrollView ref={line} horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" accessibilityLabel={t("search.chips.label")} contentContainerStyle={styles.line}>
        {filters.map((filter) => {
          const { id, value, tap } = filter;
          const on = value !== undefined;
          const label = on ? nameOfValue(id, value, strings) : t(NAMES[id]);
          return (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={on ? format("search.chip.remove", label) : format("phone.search.filterBy", label)}
              android_ripple={{ color: colors.line }}
              onPress={() => {
                press(filter);
              }}
              style={styles.touch}
            >
              <View style={[styles.chip, on ? { backgroundColor: colors.container, borderColor: colors.container } : { borderColor: colors.outline }]}>
                <Text size="subject" weight="medium" color={on ? "onContainer" : "strong"} lines={1} style={styles.name}>
                  {label}
                </Text>
                {on ? <Icon name="close" size={18} color="onContainer" /> : tap.kind !== "run" && <Icon name="keyboard_arrow_down" size={18} color="strong" />}
              </View>
            </Pressable>
          );
        })}
      </ScrollView>
      <Dialog
        open={asking}
        from="bottom"
        onClose={() => {
          setAsking(false);
        }}
      >
        <Text accessibilityRole="header" size="bar" weight="medium" color="strong" style={styles.title}>
          {t("phone.search.date")}
        </Text>
        <Card>
          {DAY_CHOICES.map((days, at) => (
            <SettingRow
              key={days}
              first={at === 0}
              icon="calendar_month"
              iconColor="text"
              title={t(DAYS[days])}
              onPress={() => {
                setAsking(false);
                go(withDays(text, days));
              }}
            />
          ))}
        </Card>
        <Text size="note" color="muted" style={styles.note}>
          {t("phone.search.dateTip")}
        </Text>
      </Dialog>
    </View>
  );
}

const NAMES = {
  from: "search.chip.from",
  to: "search.chip.to",
  label: "phone.search.label",
  attachment: "phone.search.attachment",
  date: "phone.search.date",
  unread: "search.chip.isUnread",
  anywhere: "search.scopeEverything",
} as const;

function nameOfValue(id: Filter["id"], value: FilterValue, { t, format, region }: Translator): string {
  switch (value.kind) {
    case "on":
      return t(id === "attachment" ? "search.chip.hasAttachment" : NAMES[id]);
    case "text":
      return `${t(NAMES[id])}: ${value.text}`;
    case "days":
      return t(DAYS[value.days as keyof typeof DAYS]);
    case "dates": {
      const day = (iso: string): string => new Intl.DateTimeFormat(region, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(iso));
      const { after, before } = value;
      if (after === undefined) return format("phone.search.before", day(before ?? ""));
      return before === undefined ? format("phone.search.since", day(after)) : format("phone.search.between", day(after), day(before));
    }
  }
}

const styles = StyleSheet.create({
  line: { paddingHorizontal: MARGIN, gap: 8 },
  touch: { minHeight: 48, justifyContent: "center" },
  chip: { minHeight: 36, borderWidth: 1, borderRadius: 10, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 13 },
  name: { maxWidth: 220 },
  title: { paddingHorizontal: 34, paddingTop: 22, paddingBottom: 14 },
  note: { paddingHorizontal: 34, paddingTop: 12 },
});
