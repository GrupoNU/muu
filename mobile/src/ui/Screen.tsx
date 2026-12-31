import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "../theme/ThemeProvider";
import { BottomVeil } from "./BottomVeil";
import { ScreenHeader } from "./ScreenHeader";

export interface ScreenProps {
  /** Undefined: no bar, and so no way back. For the first screen of all. */
  readonly title: string | undefined;
  /** Grouped cards sit on a grey ground. */
  readonly sunk?: boolean;
  readonly close?: boolean;
  readonly children: ReactNode;
}

/** A screen with a title, a way back and content that scrolls. */
export function Screen({ title, sunk = false, close = false, children }: ScreenProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  return (
    <View
      style={[
        styles.fill,
        { backgroundColor: sunk ? colors.sunk : colors.background },
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      {title === undefined ? (
        <View style={styles.noBar} />
      ) : (
        <ScreenHeader
          title={title}
          close={close}
          onBack={() => {
            router.back();
          }}
        />
      )}
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
      >
        {children}
      </ScrollView>
      <BottomVeil color={sunk ? "sunk" : "background"} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  noBar: { height: 40 },
  content: { flexGrow: 1, width: "100%", maxWidth: 660, alignSelf: "center" },
});
