import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "../theme/ThemeProvider";
import type { Colors } from "../theme/tokens";

/** Android's three buttons take 48 of these; the line of the gestures, half. */
const BUTTONS = 40;

/**
 * Behind Android's three buttons, over what scrolls: the end of a list goes on under
 * them, and its words would mix with them. The line of the gestures needs none.
 * It goes after what scrolls, and before what floats.
 */
export function BottomVeil({ color = "background" }: { readonly color?: keyof Colors }) {
  const { colors } = useTheme();
  const { bottom } = useSafeAreaInsets();
  if (bottom < BUTTONS) return null;
  return <View testID="bottom-veil" pointerEvents="none" style={[styles.veil, { height: bottom, backgroundColor: `${colors[color]}f2` }]} />;
}

const styles = StyleSheet.create({ veil: { position: "absolute", left: 0, right: 0, bottom: 0 } });
