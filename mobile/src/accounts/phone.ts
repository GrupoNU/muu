import * as Network from "expo-network";
import { Platform } from "react-native";

import native from "../../modules/muu-device";
import { APP_ID, APP_VERSION, CLIENT_NAME } from "../build/appInfo";
import { nativeKeyRing } from "../device/keys";
import { systemSrv } from "../device/srv";
import { secureVault } from "../device/vault";
import { platformFetch } from "../net/fetchAdapter";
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
  fetchImpl: platformFetch,
  crypto: { sha256: (text) => native.sha256(text), random: (bytes) => native.random(bytes) },
  keys: nativeKeyRing(native),
  vault: secureVault,
  openPage,
  resolveSrv: systemSrv(native),
  isOnline: async () => (await Network.getNetworkStateAsync()).isInternetReachable !== false,
};

/** For the person to recognize on the page: the maker and model, or just "iPhone". */
function deviceName(): string {
  if (Platform.OS === "ios") return Platform.isPad ? "iPad" : "iPhone";
  const { Brand = "", Model = "Android" } = Platform.constants as { readonly Brand?: string; readonly Model?: string };
  const brand = Brand.slice(0, 1).toUpperCase() + Brand.slice(1);
  return Model.toLowerCase().startsWith(Brand.toLowerCase()) ? Model : `${brand} ${Model}`;
}
