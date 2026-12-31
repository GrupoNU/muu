import Constants from "expo-constants";

import { DEFAULT_APP_ID, DEFAULT_APP_NAME, DEFAULT_SOURCE_URL, sourceLink } from "./buildInfo";

/** What app.config.ts resolved when this app was built. */
const config = Constants.expoConfig;
const extra = (config?.extra ?? {}) as {
  readonly appId?: string;
  readonly clientName?: string;
  readonly commit?: string;
  readonly sourceUrl?: string;
  readonly isOpen?: boolean;
  readonly pushRelay?: string;
};

/** Also the scheme the sign-in page comes back to. */
export const APP_ID = extra.appId ?? DEFAULT_APP_ID;
/** What a server is told the app is called. */
export const CLIENT_NAME = extra.clientName ?? DEFAULT_APP_NAME;
export const APP_SOURCE_URL = extra.sourceUrl ?? DEFAULT_SOURCE_URL;
export const APP_NAME = config?.name ?? DEFAULT_APP_NAME;
export const APP_VERSION = config?.version ?? "0";
/** Its files can be looked into, or it speaks without encryption: not for anybody's mail. */
export const IS_OPEN_BUILD = extra.isOpen === true;
/** Who carries its notices. Without one, this app has none with the app closed. */
export const PUSH_RELAY = extra.pushRelay;
export const APP_COMMIT = extra.commit ?? "dev";
export const APP_SOURCE = sourceLink({
  commit: APP_COMMIT,
  sourceUrl: APP_SOURCE_URL,
});
