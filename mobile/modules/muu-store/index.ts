import { requireOptionalNativeModule } from "expo";

import type { Stores } from "../../src/store/stores";

/** What android/ next to this file implements. Undefined on iOS, for now. */
export const nativeStores = requireOptionalNativeModule<Stores>("MuuStore") ?? undefined;
