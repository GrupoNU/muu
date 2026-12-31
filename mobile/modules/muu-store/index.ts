import { requireOptionalNativeModule } from "expo";

import type { SealedFiles } from "../../src/store/files";
import type { Stores } from "../../src/store/stores";

export interface MuuStoreModule extends Stores, SealedFiles {
  /** The network costs money, by what the system says of it. */
  isMetered(): boolean;
  /** Android says that it has little memory, or it has less than 3 GB. */
  isSmall(): boolean;
  /** Android asks for memory. */
  addListener(event: "onTrimMemory", listener: () => void): { remove(): void };
}

/** What android/ and ios/ next to this file implement. */
export const nativeStores = requireOptionalNativeModule<MuuStoreModule>("MuuStore") ?? undefined;
