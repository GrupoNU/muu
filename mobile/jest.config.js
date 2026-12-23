/** @type {import("jest").Config} */
module.exports = {
  preset: "jest-expo",
  roots: ["<rootDir>/src"],
  testMatch: ["**/*.test.{ts,tsx}"],
  // The preset would report an empty run as a success.
  passWithNoTests: false,
  // Babel's helpers are imported from @muu/core's files, which have no
  // node_modules above them that contains them.
  modulePaths: ["<rootDir>/node_modules"],
  resolver: "<rootDir>/src/test/resolver.js",
  setupFiles: ["react-native-gesture-handler/jestSetup"],
  setupFilesAfterEnv: ["<rootDir>/src/test/setup.ts"],
};
