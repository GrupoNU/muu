import * as SecureStore from "expo-secure-store";

import { PhoneSettingsStore } from "./phoneSettings";
import { RecentSearches } from "./recentSearches";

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

const SEARCHES = "muu.recent-searches";
let searches: RecentSearches | undefined;

/** Encrypted by the phone. Read once, before anybody searches. */
export const thisPhonesSearches = (): RecentSearches =>
  (searches ??= new RecentSearches({
    read: () => SecureStore.getItemAsync(SEARCHES),
    write: (text) => SecureStore.setItemAsync(SEARCHES, text),
    erase: () => SecureStore.deleteItemAsync(SEARCHES),
  }));
