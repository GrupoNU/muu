const { transformIgnorePatterns: PRESET } = require("jest-expo/jest-preset");

/** @type {import("jest").Config} */
module.exports = {
  preset: "jest-expo",
  roots: ["<rootDir>/src", "<rootDir>/tools"],
  testMatch: ["**/*.test.{ts,tsx}"],
  // The preset would report an empty run as a success.
  passWithNoTests: false,
  // Some go through the whole app, on a machine that is doing other things.
  testTimeout: 30_000,
  // Babel's helpers are imported from @muu/core's files, which have no
  // node_modules above them that contains them.
  modulePaths: ["<rootDir>/node_modules"],
  resolver: "<rootDir>/src/test/resolver.js",
  // The preset's list, and the HTML parser: it only comes as ES modules.
  transformIgnorePatterns: PRESET.map((pattern) => pattern.replace("(?!", "(?!parse5|entities|")),
  setupFiles: ["react-native-gesture-handler/jestSetup"],
  setupFilesAfterEnv: ["<rootDir>/src/test/setup.ts"],
};
