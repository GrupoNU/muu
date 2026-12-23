const path = require("node:path");

const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// @muu/core is linked from outside this folder, and Expo's automatic setup
// only recognises npm workspaces. See packages/core/README.md.
config.watchFolders = [path.resolve(__dirname, "../packages/core")];
config.resolver.nodeModulesPaths = [path.resolve(__dirname, "node_modules")];

module.exports = config;
