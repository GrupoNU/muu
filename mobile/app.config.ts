import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { ExpoConfig } from "expo/config";

import { resolveBuildInfo } from "./src/build/buildInfo.ts";
import { resolvePush } from "./src/build/pushInfo.ts";

/**
 * The native projects are generated from this file (`npm run prebuild`).
 *
 * The committed identifier is a placeholder on purpose. An application id
 * cannot change once an app is published, so the real one is supplied by the
 * publisher's build, through the environment, and never by this file.
 */
const { appId, appName, clientName, commit, sourceUrl, isOpen } = resolveBuildInfo(process.env, () =>
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: __dirname, encoding: "utf8" }),
);

/** Who brings notices to this build, if anybody does. */
const push = resolvePush(process.env, appId, (path) => {
  const file = resolve(__dirname, path);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
});

const INK = "#111418";
const DARK_BACKGROUND = "#0f1118";

const config: ExpoConfig = {
  name: appName,
  slug: "muu",
  version: "0.1.0",
  // The device session's redirect is a private-use scheme equal to the id
  // (docs/specs/L2-device-sessions.md §5.4).
  scheme: appId,
  platforms: ["android", "ios"],
  orientation: "default",
  userInterfaceStyle: "automatic",
  icon: "./assets/icon.png",
  ios: {
    bundleIdentifier: appId,
    supportsTablet: true,
  },
  android: {
    package: appId,
    // Mail and sessions must not travel to a cloud backup, nor to another phone
    // (tools/withNoBackup.js).
    allowBackup: false,
    // Turning this on breaks "back" on Android 13 to 15: React Native 0.88 only
    // answers the new system callback from Android 16 (ReactActivity.onCreate),
    // so the gesture left the app from any screen. Try again with each release.
    predictiveBackGestureEnabled: false,
    adaptiveIcon: {
      foregroundImage: "./assets/icon-foreground.png",
      monochromeImage: "./assets/icon-monochrome.png",
      backgroundColor: "#ffffff",
    },
    // Requested by the template or by a dependency, and not used.
    blockedPermissions: [
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
      "android.permission.SYSTEM_ALERT_WINDOW",
      "android.permission.VIBRATE",
    ],
  },
  plugins: [
    "expo-router",
    // The generic exp+ scheme is for Expo Go style launching; the app id is enough.
    ["expo-dev-client", { addGeneratedScheme: false }],
    "expo-localization",
    // No Face ID: the system's own lock is the lock. Backups: tools/withNoBackup.js.
    ["expo-secure-store", { faceIDPermission: false, configureAndroidBackup: false }],
    "expo-web-browser",
    "./tools/withNoBackup.js",
    "./tools/withCheckedOpenssl.js",
    ["./tools/withPush.js", { firebase: push.firebase, hasDoor: push.hasDoor }],
    // Test builds only: tools/test-tunnel/wire.ts.
    ...(process.env.EXPO_PUBLIC_MUU_TEST_TUNNEL ? ["./tools/test-tunnel/withTunnel.js"] : []),
    "expo-status-bar",
    "expo-system-ui",
    [
      "expo-splash-screen",
      {
        image: "./assets/splash.png",
        imageWidth: 140,
        backgroundColor: "#ffffff",
        dark: { image: "./assets/splash-dark.png", backgroundColor: DARK_BACKGROUND },
      },
    ],
  ],
  extra: { appId, clientName, commit, sourceUrl, isOpen, pushRelay: push.relay },
  primaryColor: INK,
};

export default config;
