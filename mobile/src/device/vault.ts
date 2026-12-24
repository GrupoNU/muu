import * as SecureStore from "expo-secure-store";

/** Small secrets, encrypted with a key the system keeps. */
export interface Vault {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  erase(name: string): Promise<void>;
}

/**
 * The Keychain on iOS; on Android, values encrypted with a key of the Android
 * Keystore. Readable after the first unlock, because a notification will need
 * it with the phone locked, and never on another device.
 */
export const secureVault: Vault = {
  get: async (name) => (await SecureStore.getItemAsync(name, OPTIONS)) ?? undefined,
  set: (name, value) => SecureStore.setItemAsync(name, value, OPTIONS),
  erase: (name) => SecureStore.deleteItemAsync(name, OPTIONS),
};

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainService: "muu",
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * One JSON document in the vault. One that does not parse counts as absent; a
 * vault that fails throws, because "there are no accounts" is not what it said.
 */
export async function readJson(vault: Vault, name: string): Promise<unknown> {
  const text = await vault.get(name);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
