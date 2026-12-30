import * as SecureStore from "expo-secure-store";

import { PhoneSettingsStore } from "./phoneSettings";

const NAME = "muu.phone-settings";

/**
 * With the other small things of the app, though it is no secret: it does not
 * need a package more. It is read at once, before the first list is drawn.
 */
export const thisPhonesSettings = new PhoneSettingsStore({
  read: () => SecureStore.getItem(NAME),
  write: (text) => {
    SecureStore.setItem(NAME, text);
  },
});
