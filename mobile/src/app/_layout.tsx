import { NavigationBar } from "expo-navigation-bar";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { StyleSheet } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import { thisPhone } from "../accounts/phone";
import { SignIns } from "../accounts/signIns";
import { IS_OPEN_BUILD } from "../build/appInfo";
import { SendBar } from "../compose/SendBar";
import { Arriving } from "../compose/Arriving";
import { MailProvider } from "../mail/MailProvider";
import { followTheme } from "../settings/theme";
import { thisPhonesSettings } from "../settings/thisPhone";
import { useTheme } from "../theme/ThemeProvider";
import { OpenBuildMark } from "../ui/OpenBuildMark";

/** One for the life of the app, whatever happens to the screens. */
const signIns = new SignIns(thisPhone);
// Before the first screen.
followTheme(thisPhonesSettings);

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={styles.fill}>
      <MailProvider signIns={signIns}>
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
      <Arriving />
      <SendBar />
      <OpenBuildMark isOpen={IS_OPEN_BUILD} />
    </>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
