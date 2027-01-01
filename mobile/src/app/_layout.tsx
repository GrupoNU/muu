import { NavigationBar } from "expo-navigation-bar";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { StyleSheet, TurboModuleRegistry } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import { thisSignIns } from "../accounts/thisSignIns";
import { IS_OPEN_BUILD } from "../build/appInfo";
import { mark } from "../build/mark";
import { SendBar } from "../compose/SendBar";
import { Arriving } from "../compose/Arriving";
import { MailProvider } from "../mail/MailProvider";
import { phoneMailOf } from "../mail/phoneMail";
import { NoticeTaps } from "../push/NoticeTaps";
import { followTheme } from "../settings/theme";
import { thisPhonesSettings } from "../settings/thisPhone";
import { useTheme } from "../theme/ThemeProvider";
import { OpenBuildMark } from "../ui/OpenBuildMark";

// Before the first screen.
followTheme(thisPhonesSettings);
phoneMailOf(thisSignIns).begin();
// The root view of the gestures looks for their native half as soon as it is on the screen, and
// closes the app when it is not there. By themselves they ask for it later, when a module runs
// only on its first use (metro.config.js).
TurboModuleRegistry.get("RNGestureHandlerModule");

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={styles.fill}>
      <MailProvider signIns={thisSignIns}>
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
  useEffect(() => {
    mark("first");
  }, []);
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
      <Arriving />
      <SendBar />
      <NoticeTaps />
      <OpenBuildMark isOpen={IS_OPEN_BUILD} />
    </>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
