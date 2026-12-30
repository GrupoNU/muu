const { withGradleProperties } = require("expo/config-plugins");

/** Both libraries bring an OpenSSL. Here there is one: tools/cxx.init.gradle says which. */
module.exports = (config) =>
  withGradleProperties(config, (mod) => {
    const key = "android.packagingOptions.pickFirsts";
    mod.modResults = mod.modResults.filter((item) => item.key !== key);
    mod.modResults.push({ type: "property", key, value: "**/libcrypto.so" });
    return mod;
  });
