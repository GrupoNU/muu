import { requireOptionalNativeModule } from "expo";

import type { SealedFiles } from "../../src/store/files";
import type { Stores } from "../../src/store/stores";

/** What android/ next to this file implements. Undefined on iOS, for now. */
export const nativeStores = requireOptionalNativeModule<Stores & SealedFiles>("MuuStore") ?? undefined;
