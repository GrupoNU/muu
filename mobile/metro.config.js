const path = require("node:path");

const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// @muu/core is linked from outside this folder, and Expo's automatic setup
// only recognises npm workspaces. See packages/core/README.md.
config.watchFolders = [path.resolve(__dirname, "../packages/core")];
config.resolver.nodeModulesPaths = [path.resolve(__dirname, "node_modules")];

// A module runs when something of it is first used, as in React Native's own
// setup. Expo leaves this off, and then all two thousand of them run before the first screen.
// What has to run at the start for what it does is imported without a name, as in index.ts.
const { getTransformOptions } = config.transformer;
config.transformer.getTransformOptions = async (...asked) => {
  const options = await getTransformOptions(...asked);
  return { ...options, transform: { ...options.transform, inlineRequires: true } };
};

// One bundler process per half of the processors is too much for a machine that
// is building the native side at the same time (tools/build-apk.mjs).
if (process.env.MUU_METRO_WORKERS) config.maxWorkers = Number(process.env.MUU_METRO_WORKERS);

// A test build that says how this phone's own engine reads hostile addresses
// (tools/engine-check).
if (process.env.EXPO_PUBLIC_MUU_ENGINE_CHECK) {
  const check = path.resolve(__dirname, "tools/engine-check/wire.ts");
  config.resolver.resolveRequest = (context, name, platform) =>
    /\/wire$/.test(name) && !context.originModulePath.includes("node_modules") && context.originModulePath !== check
      ? { type: "sourceFile", filePath: check }
      : context.resolveRequest(context, name, platform);
}

// A test build that puts the databases and their folders to the test on this phone
// (tools/store-check).
if (process.env.EXPO_PUBLIC_MUU_STORE_CHECK) {
  const check = path.resolve(__dirname, "tools/store-check/wire.ts");
  config.resolver.resolveRequest = (context, name, platform) =>
    /\/wire$/.test(name) && !context.originModulePath.includes("node_modules") && context.originModulePath !== check
      ? { type: "sourceFile", filePath: check }
      : context.resolveRequest(context, name, platform);
}

// A test build reaches a server without a public name (tools/test-tunnel).
if (process.env.EXPO_PUBLIC_MUU_TEST_TUNNEL) {
  const tunnel = path.resolve(__dirname, "tools/test-tunnel/wire.ts");
  config.resolver.resolveRequest = (context, name, platform) =>
    /\/wire$/.test(name) && !context.originModulePath.includes("node_modules")
      ? { type: "sourceFile", filePath: tunnel }
      : context.resolveRequest(context, name, platform);
}

module.exports = config;
