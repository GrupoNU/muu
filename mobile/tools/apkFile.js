/**
 * The name of an APK, by what is in it. `manifest`: what `aapt2 dump xmltree` says of its own.
 * `isSaid`: the build calls itself open, and so does the app on its screen (src/build/buildInfo.ts).
 * One that is open and does not say it is not to be kept.
 */
function apkFile({ abi, manifest, isSaid }) {
  const isOpen = /:(debuggable|usesCleartextTraffic)\b[^\n]*=true/.test(manifest) || manifest.includes("expo.modules.muupush.Door");
  if (isOpen && !isSaid) throw new Error("This build can be looked into, has a way in for tests, or speaks without encryption, and does not say so. Generate android/ again: --clean.");
  return `muu-${abi.replaceAll(",", "+")}${isSaid ? "-OPEN-not-for-real-mail" : ""}.apk`;
}

/** Rules of its own for the network count more than the manifest, and this app has none: some would let it speak without encryption. */
function checkNetwork({ manifest, isSaid }) {
  if (!isSaid && /:networkSecurityConfig\b/.test(manifest)) throw new Error("This build has rules of its own for the network, that may let it speak without encryption.");
}

module.exports = { apkFile, checkNetwork };
