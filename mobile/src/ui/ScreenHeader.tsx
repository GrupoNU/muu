import type { ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { IconButton } from "./IconButton";
import { Text } from "./Text";

export interface ScreenHeaderProps {
  readonly title?: string | undefined;
  readonly onBack: () => void;
  /** A form is left with a cross, a place with an arrow. */
  readonly close?: boolean;
  readonly children?: ReactNode;
}

export function ScreenHeader({ title, onBack, close = false, children }: ScreenHeaderProps) {
  const { t } = useStrings();
  const ios = Platform.OS === "ios";
  return (
    <View style={styles.bar}>
      <IconButton
        icon={close ? "close" : ios ? "arrow_back_ios_new" : "arrow_back"}
        size={ios && !close ? 22 : 24}
        label={t(close ? "phone.close" : "phone.back")}
        color="strong"
        onPress={onBack}
      />
      {title === undefined ? (
        <View style={styles.fill} />
      ) : (
        <Text accessibilityRole="header" size="bar" weight="medium" color="strong" lines={1} style={styles.title}>
          {title}
        </Text>
      )}
      {children}
    </View>
  );
}

export const MORE_ICON = Platform.OS === "ios" ? "more_horiz" : "more_vert";

const styles = StyleSheet.create({
  bar: { flexDirection: "row", alignItems: "center", minHeight: 56, paddingHorizontal: 4 },
  fill: { flex: 1 },
  title: { flex: 1, paddingLeft: 4 },
});
