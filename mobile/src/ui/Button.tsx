import { Pressable, StyleSheet } from "react-native";

import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "./Icon";
import type { IconName } from "./iconPaths";
import { Text } from "./Text";

export interface ButtonProps {
  readonly label: string;
  readonly icon?: IconName;
  /** One filled button per screen; the others are outlined. */
  readonly outlined?: boolean;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}

export function Button({ label, icon, outlined = false, disabled = false, onPress }: ButtonProps) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        outlined
          ? { borderWidth: 1, borderColor: colors.outline }
          : { backgroundColor: colors.accent },
        (pressed || disabled) && styles.dim,
      ]}
    >
      {icon !== undefined && <Icon name={icon} size={22} color={outlined ? "strong" : "onAccent"} />}
      <Text weight="semibold" color={outlined ? "strong" : "onAccent"}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 52,
    borderRadius: 26,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingHorizontal: 20,
    paddingVertical: 10,
  },
  dim: { opacity: 0.5 },
});
