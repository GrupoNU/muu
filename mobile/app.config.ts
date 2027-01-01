import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { ExpoConfig } from "expo/config";

import { resolveBuildInfo } from "./src/build/buildInfo.ts";
import { resolvePush } from "./src/build/pushInfo.ts";
import { appExtensions } from "./tools/withExtensions.js";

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

/** The programs that iOS runs next to the app (tools/withExtensions.js). */
const extensions = { push: push.apns, share: true };
/** What iOS says by itself of a notice, when nobody could open it: the relay names these (internal/relay). */
const UNOPENED = {
  en: { push_fallback_title: "New mail", push_fallback_body: "Open the app to see it" },
  es: { push_fallback_title: "Correo nuevo", push_fallback_body: "Abrí la app para verlo" },
};

const INK = "#111418";
const DARK_BACKGROUND = "#0f1118";
/** On iOS the camera is the only thing that asks: photos and files come from screens of the system. */
const CAMERA = {
  en: "To take a photo and attach it to the message you are writing.",
  es: "Para sacar una foto y adjuntarla al mensaje que estás escribiendo.",
};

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
    // Links that write a mail (modules/muu-write/ios/writing/Arrivals.swift). iOS gives them to the
    // phone's mail app, that is this one only when Apple lets it and the person says so.
    scheme: "mailto",
    // The first one with every fix to the decoders of pictures that messages were used to break into in
    // 2023 (CVE-2023-41064): a stranger's picture is drawn by the reader and by the system's viewer.
    // Every device with 16.4 can have it. The modules' own podspecs say the same.
    deploymentTarget: "16.7",
    supportsTablet: true,
    infoPlist: {
      NSCameraUsageDescription: CAMERA.en,
      // The system's own screens speak the person's language too.
      CFBundleAllowMixedLocalizations: true,
      // The template lets any app speak without encryption to the machines around it. Only a build
      // that nobody's mail goes in does, to reach the server of a test.
      NSAppTransportSecurity: { NSAllowsArbitraryLoads: false, NSAllowsLocalNetworking: isOpen },
    },
    // What Apple asks an app to say of itself: nothing of this leaves the phone.
    privacyManifests: {
      NSPrivacyTracking: false,
      NSPrivacyAccessedAPITypes: [
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults", NSPrivacyAccessedAPITypeReasons: ["CA92.1"] },
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp", NSPrivacyAccessedAPITypeReasons: ["C617.1"] },
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryDiskSpace", NSPrivacyAccessedAPITypeReasons: ["E174.1"] },
      ],
    },
  },
  locales: {
    en: { ios: { NSCameraUsageDescription: CAMERA.en, "Localizable.strings": UNOPENED.en } },
    es: { ios: { NSCameraUsageDescription: CAMERA.es, "Localizable.strings": UNOPENED.es } },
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
    ["./tools/withExtensions.js", extensions],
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
  extra: { appId, clientName, commit, sourceUrl, isOpen, pushRelay: push.relay, eas: { build: { experimental: { ios: { appExtensions: appExtensions(appId, extensions) } } } } },
  primaryColor: INK,
};

export default config;
