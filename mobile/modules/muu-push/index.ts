import { requireOptionalNativeModule } from "expo";

import type { NativeNotices } from "../../src/push/native";

/** What android/ and ios/ next to this file implement. */
export const nativeNotices = requireOptionalNativeModule<NativeNotices>("MuuPush") ?? undefined;
