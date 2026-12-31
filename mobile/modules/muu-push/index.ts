import { requireOptionalNativeModule } from "expo";

import type { NativeNotices } from "../../src/push/native";

/** What android/ next to this file implements. Undefined on iOS, for now. */
export const nativeNotices = requireOptionalNativeModule<NativeNotices>("MuuPush") ?? undefined;
