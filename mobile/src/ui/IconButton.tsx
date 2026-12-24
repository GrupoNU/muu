import { Pressable, StyleSheet, type AccessibilityState } from "react-native";

import { useTheme } from "../theme/ThemeProvider";
import { TOUCH, type Colors } from "../theme/tokens";
import { Icon } from "./Icon";
import type { IconName } from "./iconPaths";

export interface IconButtonProps {
  readonly icon: IconName;
  /** What it does, for whoever cannot see the icon. */
  readonly label: string;
  readonly onPress: () => void;
  readonly size?: number;
  readonly color?: keyof Colors;
  readonly state?: AccessibilityState;
}

export function IconButton({ icon, label, onPress, size = 24, color = "text", state }: IconButtonProps) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...(state === undefined ? {} : { accessibilityState: state })}
      android_ripple={{ color: colors.outline, borderless: true, radius: 22 }}
      onPress={onPress}
      style={({ pressed }) => [styles.button, pressed && styles.pressed]}
    >
      <Icon name={icon} size={size} color={color} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.7 },
});
