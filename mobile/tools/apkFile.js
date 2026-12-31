/**
 * The name of an APK, by what is in it. `manifest`: what `aapt2 dump xmltree` says of its own.
 * `isSaid`: the build calls itself open, and so does the app on its screen (src/build/buildInfo.ts).
 * One that is open and does not say it is not to be kept.
 */
function apkFile({ abi, manifest, isSaid }) {
  // Rules of its own for the network would count more than the manifest, and it has none.
  const isOpen = /:(debuggable|usesCleartextTraffic)\b[^\n]*=true/.test(manifest) || /:networkSecurityConfig\b/.test(manifest);
  if (isOpen && !isSaid) throw new Error("This build can be looked into, or speaks without encryption, and does not say so. Generate android/ again: --clean.");
  return `muu-${abi.replaceAll(",", "+")}${isSaid ? "-OPEN-not-for-real-mail" : ""}.apk`;
}

module.exports = { apkFile };
