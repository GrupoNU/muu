import * as Network from "expo-network";
import { AppState, Platform, Settings } from "react-native";

import native from "../../modules/muu-device";
import { nativeMail } from "../../modules/muu-mail";
import { nativeNotices } from "../../modules/muu-push";
import { nativeStores } from "../../modules/muu-store";
import { APP_ID, APP_VERSION, CLIENT_NAME, PUSH_RELAY } from "../build/appInfo";
import { nativeKeyRing } from "../device/keys";
import { systemSrv } from "../device/srv";
import { secureVault } from "../device/vault";
import { drafts, uploader } from "../compose/phoneFiles";
import { sendingFiles } from "../compose/fileBody";
import { platformFetch } from "../net/fetchAdapter";
import { opSqlite } from "../store/opSqlite";
import { openPage } from "./browser";
import type { Phone } from "./signIns";

/** This phone, for real. */
export const thisPhone: Phone = {
  app: {
    clientName: CLIENT_NAME,
    softwareId: "github.com/GrupoNU/muu/mobile",
    softwareVersion: APP_VERSION,
    redirectUri: `${APP_ID}:/oauth/callback`,
    deviceName: deviceName(),
    devicePlatform: Platform.OS === "ios" ? "ios" : "android",
  },
  fetchImpl: sendingFiles(platformFetch, uploader),
  crypto: { sha256: (text) => native.sha256(text), random: (bytes) => native.random(bytes) },
  keys: nativeKeyRing(native),
  vault: secureVault,
  files: nativeMail,
  drafts,
  stores: nativeStores,
  driver: opSqlite,
  keeping: nativeStores === undefined ? undefined : { sealed: nativeStores, isMetered, isSmall: isSmall(), onMemory },
  notices: nativeNotices === undefined || PUSH_RELAY === undefined ? undefined : { native: nativeNotices, relay: PUSH_RELAY, appId: APP_ID, isInFront: Platform.OS === "ios" ? () => AppState.currentState === "active" : undefined },
  openPage,
  resolveSrv: systemSrv(native),
  isNewInstall,
  isOnline: async () => (await Network.getNetworkStateAsync()).isInternetReachable !== false,
};

/** What nobody knows counts as costing money. */
function isMetered(): boolean {
  try {
    return nativeStores?.isMetered() !== false;
  } catch {
    return true;
  }
}

function onMemory(listener: () => void): () => void {
  const subscription = nativeStores?.addListener("onTrimMemory", listener);
  return () => subscription?.remove();
}

function isSmall(): boolean {
  try {
    return nativeStores?.isSmall() !== false;
  } catch {
    return true;
  }
}

/** iOS keeps these with the app, and deletes them with it. Android deletes everything. */
function isNewInstall(): boolean {
  if (Platform.OS !== "ios" || Settings.get("installed") === 1) return false;
  Settings.set({ installed: 1 });
  return true;
}

/** For the person to recognize on the page: the maker and model, or just "iPhone". */
function deviceName(): string {
  if (Platform.OS === "ios") return Platform.isPad ? "iPad" : "iPhone";
  const { Brand = "", Model = "Android" } = Platform.constants as { readonly Brand?: string; readonly Model?: string };
  const brand = Brand.slice(0, 1).toUpperCase() + Brand.slice(1);
  return Model.toLowerCase().startsWith(Brand.toLowerCase()) ? Model : `${brand} ${Model}`;
}
