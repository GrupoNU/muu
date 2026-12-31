import * as SecureStore from "expo-secure-store";

import { PhoneSettingsStore } from "./phoneSettings";
import { RecentSearches } from "./recentSearches";

const NAME = "muu.phone-settings";

/** What was searched for tells of the mail: on iOS neither goes to a backup nor to another phone, as the vault's. */
const HERE: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

/**
 * With the other small things of the app, though it is no secret: it does not
 * need a package more. It is read at once, before the first list is drawn.
 */
export const thisPhonesSettings = new PhoneSettingsStore({
  read: () => SecureStore.getItem(NAME, HERE),
  write: (text) => {
    SecureStore.setItem(NAME, text, HERE);
  },
});

const SEARCHES = "muu.recent-searches";
let searches: RecentSearches | undefined;

/** Encrypted by the phone. Read once, before anybody searches. */
export const thisPhonesSearches = (): RecentSearches =>
  (searches ??= new RecentSearches({
    read: () => SecureStore.getItemAsync(SEARCHES, HERE),
    write: (text) => SecureStore.setItemAsync(SEARCHES, text, HERE),
    erase: () => SecureStore.deleteItemAsync(SEARCHES, HERE),
  }));
