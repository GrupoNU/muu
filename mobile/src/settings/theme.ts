import type { Theme } from "@muu/core/mail/prefs";
import { Appearance } from "react-native";

import type { PhoneSettingsStore } from "./phoneSettings";

/**
 * Puts the theme that the person chose on the whole app, and not only on its own
 * screens: the system's questions, the keyboard and the calendar follow it too.
 */
export function followTheme(settings: PhoneSettingsStore, wear: (scheme: "light" | "dark" | "auto") => void = Appearance.setColorScheme): void {
  let worn: Theme = "system";
  const follow = (): void => {
    const { theme } = settings.getState();
    if (theme === worn) return;
    worn = theme;
    wear(theme === "system" ? "auto" : theme);
  };
  follow();
  settings.subscribe(follow);
}
