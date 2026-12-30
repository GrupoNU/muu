import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { useTheme } from "../theme/ThemeProvider";
import type { Colors } from "../theme/tokens";
import { Icon } from "./Icon";
import type { IconName } from "./iconPaths";
import { Text } from "./Text";

export interface SettingRowProps {
  readonly icon: IconName;
  readonly iconColor?: keyof Colors;
  readonly title: string;
  readonly body?: string;
  readonly value?: string;
  /** At the end: an arrow, a switch. */
  readonly end?: ReactNode;
  readonly first?: boolean;
  /** Without it, the row only informs. */
  readonly onPress?: (() => void) | undefined;
  readonly role?: "button" | "link";
  readonly hint?: string;
  /** One of several, of which one is chosen. */
  readonly chosen?: boolean;
}

export function SettingRow({
  icon,
  iconColor = "muted",
  title,
  body,
  value,
  end,
  first = false,
  onPress,
  role = "button",
  hint,
  chosen,
}: SettingRowProps) {
  const { colors } = useTheme();
  const content = (
    <>
      <Icon name={icon} color={iconColor} />
      <View style={[styles.main, { borderTopColor: first ? "transparent" : colors.line }]}>
        <View style={styles.words}>
          <Text color="strong">{title}</Text>
          {body !== undefined && (
            <Text size="note" color="muted">
              {body}
            </Text>
          )}
        </View>
        {value !== undefined && (
          <Text size="message" color="muted">
            {value}
          </Text>
        )}
        {chosen === true && <Icon name="check" color="accent" />}
        {end}
      </View>
    </>
  );
  if (onPress === undefined) {
    return (
      <View
        accessible={end === undefined}
        {...(end === undefined ? { accessibilityLabel: [title, value, body].filter((part) => part !== undefined).join(", ") } : {})}
        style={styles.row}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole={chosen === undefined ? role : "radio"}
      accessibilityState={chosen === undefined ? {} : { checked: chosen }}
      accessibilityHint={hint}
      android_ripple={{ color: colors.line }}
      onPress={onPress}
      style={styles.row}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 14, paddingLeft: 18 },
  main: {
    flex: 1,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 10,
    paddingRight: 16,
    borderTopWidth: 1,
  },
  words: { flex: 1 },
});
