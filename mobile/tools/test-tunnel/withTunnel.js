const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

/** Lets a test build speak plain HTTP, which it only does to its own localhost. */
module.exports = (config) =>
  withAndroidManifest(config, (mod) => {
    AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults).$["android:usesCleartextTraffic"] = "true";
    return mod;
  });
