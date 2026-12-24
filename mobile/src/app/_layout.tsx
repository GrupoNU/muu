import { NavigationBar } from "expo-navigation-bar";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { StyleSheet } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import { MailProvider } from "../mail/MailProvider";
import { useTheme } from "../theme/ThemeProvider";

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={styles.fill}>
      <MailProvider>
        <Screens />
      </MailProvider>
    </GestureHandlerRootView>
  );
}

/**
 * A native stack: the system's own transitions and the swipe from the edge on
 * iOS come with it, and Android's back gesture goes one screen back.
 */
function Screens() {
  const { colors, scheme } = useTheme();
  const bars = scheme === "dark" ? "light" : "dark";
  return (
    <>
      <StatusBar style={bars} />
      <NavigationBar style={bars} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
