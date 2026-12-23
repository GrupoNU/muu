import Constants from "expo-constants";

import { DEFAULT_APP_NAME, DEFAULT_SOURCE_URL, sourceLink } from "./buildInfo";

/** What app.config.ts resolved when this app was built. */
const config = Constants.expoConfig;
const extra = (config?.extra ?? {}) as { readonly commit?: string; readonly sourceUrl?: string };

export const APP_NAME = config?.name ?? DEFAULT_APP_NAME;
export const APP_VERSION = config?.version ?? "0";
export const APP_COMMIT = extra.commit ?? "dev";
export const APP_SOURCE = sourceLink({
  commit: APP_COMMIT,
  sourceUrl: extra.sourceUrl ?? DEFAULT_SOURCE_URL,
});
