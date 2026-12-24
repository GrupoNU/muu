import type { ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "./Icon";
import type { IconName } from "./iconPaths";
import { ScreenHeader } from "./ScreenHeader";
import { Text } from "./Text";

export interface StatementProps {
  /** The picture at the top: an icon in a tile, or something of its own. */
  readonly icon?: IconName;
  readonly mark?: ReactNode;
  readonly title: string;
  /** What happened, what is safe and how to go on, one paragraph each. */
  readonly paragraphs: readonly (string | undefined)[];
  /** Between the words and the buttons. */
  readonly children?: ReactNode;
  readonly buttons?: ReactNode;
}

/** The approved shape of everything that is not mail: it says one thing. */
export function Statement({ icon, mark, title, paragraphs, children, buttons }: StatementProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      contentContainerStyle={[styles.page, { paddingBottom: insets.bottom + 24 }]}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.words}>
        {mark ??
          (icon !== undefined && (
            <View style={[styles.tile, { backgroundColor: colors.field }]}>
              <Icon name={icon} size={32} color="strong" />
            </View>
          ))}
        <Text accessibilityRole="header" size="headline" weight="bold" color="strong" style={styles.title}>
          {title}
        </Text>
        {paragraphs.map(
          (paragraph) =>
            paragraph !== undefined && (
              <Text key={paragraph} color="muted">
                {paragraph}
              </Text>
            ),
        )}
        {children}
      </View>
      <View style={styles.buttons}>{buttons}</View>
    </ScrollView>
  );
}

/** A statement that takes the whole screen, with a way back. */
export function StatementScreen({ onBack, ...statement }: StatementProps & { readonly onBack?: (() => void) | undefined }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.fill, { backgroundColor: colors.background, paddingTop: insets.top }]}>
      {onBack === undefined ? <View style={styles.noBar} /> : <ScreenHeader onBack={onBack} />}
      <Statement {...statement} />
    </View>
  );
}

/** Something to read letter by letter: a host, a code. Whole, never cut. */
export function DetailBox({
  label,
  strong,
  detail,
  warn = false,
}: {
  readonly label: string;
  readonly strong: string;
  readonly detail?: string;
  readonly warn?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View
      accessible
      accessibilityLabel={[label, strong, detail].filter(Boolean).join(", ")}
      style={[styles.box, { backgroundColor: colors.field }, warn && { borderWidth: 2, borderColor: colors.star }]}
    >
      <Text size="note" color="muted">
        {label}
      </Text>
      <Text weight="semibold" color="strong" selectable>
        {strong}
      </Text>
      {detail !== undefined && (
        <Text size="note" color="muted" selectable>
          {detail}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  noBar: { height: 24 },
  page: { flexGrow: 1, paddingHorizontal: 24, width: "100%", maxWidth: 560, alignSelf: "center" },
  words: { flexGrow: 1, gap: 12, paddingTop: 12, paddingBottom: 28 },
  tile: { width: 68, height: 68, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  title: { marginTop: 14 },
  buttons: { gap: 12 },
  box: { borderRadius: 14, padding: 16, gap: 4, marginTop: 8 },
});
