import type { ExpoConfig } from "expo/config";

import type { PushInfo } from "../src/build/pushInfo";

declare const withPush: (config: ExpoConfig, push: Pick<PushInfo, "firebase" | "hasDoor">) => ExpoConfig;
export = withPush;
