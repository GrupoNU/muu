const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

/**
 * Lets a test build speak plain HTTP, which it only does to its own localhost, and be looked
 * at with the system's profilers. That does not make it slower, as being debuggable does.
 */
module.exports = (config) =>
  withAndroidManifest(config, (mod) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    app.$["android:usesCleartextTraffic"] = "true";
    app.profileable = [{ $: { "android:shell": "true" } }];
    return mod;
  });
