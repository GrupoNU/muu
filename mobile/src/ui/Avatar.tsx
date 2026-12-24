import { initialsFor } from "@muu/core/mail/format";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "./Icon";
import { Text } from "./Text";

export interface AvatarProps {
  readonly name: string;
  readonly size?: number;
  readonly selected?: boolean;
  /** The person using the app: in the accent, not in grey. */
  readonly own?: boolean;
  /** Nobody could check who this is. */
  readonly unknown?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * A person: a grey circle with initials. Companies are rounded squares, and
 * the only colour on screen is theirs (see CompanyLogo).
 */
export function Avatar({ name, size = 40, selected = false, own = false, unknown = false, style }: AvatarProps) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.circle,
        { width: size, height: size, borderRadius: size / 2 },
        { backgroundColor: selected || own ? colors.accent : colors.avatar },
        style,
      ]}
    >
      {selected ? (
        <Icon name="check" size={22} color="onAccent" />
      ) : (
        <Text
          allowFontScaling={false}
          weight="semibold"
          color={own ? "onAccent" : "onAvatar"}
          style={{ fontSize: size * 0.35, lineHeight: size * 0.5 }}
        >
          {unknown ? "?" : initialsFor(name).toLocaleUpperCase()}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ circle: { alignItems: "center", justifyContent: "center" } });
