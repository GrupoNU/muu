import type { ReactNode } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { BottomVeil } from "./BottomVeil";

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** Under the search bar, in the middle, or up from the bottom edge. */
  readonly from: "top" | "middle" | "bottom";
  readonly children: ReactNode;
}

/** A card over the screen. The system's back gesture closes it. */
export function Dialog({ open, onClose, from, children }: DialogProps) {
  const { colors } = useTheme();
  const { t } = useStrings();
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible={open}
      transparent
      animationType={from === "bottom" ? "slide" : "fade"}
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={["portrait", "landscape"]}
      onRequestClose={onClose}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("phone.close")}
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
        onPress={onClose}
      />
      <View
        accessibilityViewIsModal
        style={[
          styles.card,
          { backgroundColor: colors.sunk },
          from === "top" ? [styles.top, { marginTop: insets.top + 8 }] : from === "middle" ? styles.middle : styles.bottom,
        ]}
      >
        <ScrollView
          bounces={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={from === "bottom" ? { paddingBottom: insets.bottom + 16 } : undefined}
        >
          {children}
        </ScrollView>
        {from === "bottom" && <BottomVeil color="sunk" />}
      </View>
    </Modal>
  );
}

const SHEET_RADIUS = Platform.OS === "ios" ? 34 : 28;
const styles = StyleSheet.create({
  card: { overflow: "hidden", maxHeight: "86%", width: "100%", maxWidth: 480, alignSelf: "center" },
  top: { marginHorizontal: 14, width: "auto", alignSelf: "stretch", borderRadius: 28 },
  middle: { marginVertical: "auto", width: "86%", borderRadius: 28 },
  bottom: { marginTop: "auto", borderTopLeftRadius: SHEET_RADIUS, borderTopRightRadius: SHEET_RADIUS },
});
