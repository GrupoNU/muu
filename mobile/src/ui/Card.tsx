import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Text } from "./Text";

/** Rows that belong together. */
export function Card({ children }: { readonly children: ReactNode }) {
  const { colors } = useTheme();
  return <View style={[styles.card, { backgroundColor: colors.raised }]}>{children}</View>;
}

export function GroupTitle({ children }: { readonly children: string }) {
  return (
    <Text accessibilityRole="header" size="note" weight="medium" color="muted" style={styles.title}>
      {children}
    </Text>
  );
}

export function GroupNote({ children }: { readonly children: string }) {
  return (
    <Text size="note" color="muted" style={styles.note}>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 22, marginHorizontal: MARGIN, overflow: "hidden" },
  title: { paddingTop: 20, paddingBottom: 8, paddingHorizontal: 32 },
  note: { paddingTop: 12, paddingHorizontal: 32 },
});
