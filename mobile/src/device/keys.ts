import { joinedSignature, type DeviceKey } from "@muu/core/signin/proof";

import type { MuuDeviceModule, NativeKey } from "../../modules/muu-device";

/** A key of the phone's, and where it lives. */
export interface HeldKey extends DeviceKey {
  /** "strongbox", "tee" (Android), "enclave" (iOS), or "software" when there is no better. */
  readonly storage: string;
}

/**
 * The keys of the sign-ins, one each. The private half is made inside the
 * phone's security hardware and stays there: this can use it and erase it, and
 * nothing can read it.
 */
export interface KeyRing {
  create(name: string): Promise<HeldKey>;
  /** Undefined when there is none, as after restoring another phone's backup. */
  open(name: string): Promise<HeldKey | undefined>;
  erase(name: string): Promise<void>;
  names(): Promise<readonly string[]>;
}

export function nativeKeyRing(native: MuuDeviceModule): KeyRing {
  const held = (name: string, { x, y, storage }: NativeKey): HeldKey => ({
    x,
    y,
    storage,
    sign: async (text) => joinedSignature(await native.sign(name, text)),
  });
  return {
    create: async (name) => held(name, await native.createKey(name)),
    open: async (name) => {
      const key = await native.readKey(name);
      return key === null ? undefined : held(name, key);
    },
    erase: (name) => native.deleteKey(name),
    names: () => native.listKeys(),
  };
}
