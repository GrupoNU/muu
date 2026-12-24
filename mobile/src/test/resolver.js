/**
 * Jest takes one resolver. This one keeps React Native's for everything, and
 * gives the animation libraries their own builds without native code.
 */
const reactNative = require("@react-native/jest-preset/jest/resolver.js");
const reanimated = require("react-native-reanimated/jest/resolver.js");
const worklets = require("react-native-worklets/jest/resolver.js");

const ANIMATION = /react-native-(worklets|reanimated)/;

module.exports = (request, options) => {
  // Gesture Handler joins the two runtimes in native code that is not here.
  if (request.endsWith("/installUIRuntimeBindings")) {
    return options.defaultResolver(`${request}.web`, options);
  }
  if (!ANIMATION.test(request) && !ANIMATION.test(options.basedir)) {
    return reactNative(request, options);
  }
  return reanimated(request, {
    ...options,
    defaultResolver: (inner, innerOptions) =>
      worklets(inner, { ...innerOptions, defaultResolver: options.defaultResolver }),
  });
};
