import { apkFile, checkNetwork } from "./apkFile";

const line = (name: string, value: string): string => `        A: http://schemas.android.com/apk/res/android:${name}(0x0101000f)=${value}\n`;
const abi = "armeabi-v7a,arm64-v8a";

it("keeps none with rules of its own for the network, that may let it speak without encryption", () => {
  const manifest = line("networkSecurityConfig", "@0x7f140003");
  expect(() => { checkNetwork({ manifest, isSaid: false }); }).toThrow("without encryption");
  expect(() => { checkNetwork({ manifest, isSaid: true }); }).not.toThrow();
  expect(() => { checkNetwork({ manifest: line("usesCleartextTraffic", "false"), isSaid: false }); }).not.toThrow();
});

it("says in its name what a build that can be looked into is", () => {
  expect(apkFile({ abi, manifest: line("allowBackup", "false"), isSaid: false })).toBe("muu-armeabi-v7a+arm64-v8a.apk");
  for (const name of ["debuggable", "usesCleartextTraffic"]) expect(apkFile({ abi: "x86_64", manifest: line(name, "true"), isSaid: true })).toBe("muu-x86_64-OPEN-not-for-real-mail.apk");
});

it("keeps none that is open and does not say it, as with an android/ that was left from another build", () => {
  for (const name of ["debuggable", "usesCleartextTraffic"]) {
    expect(() => apkFile({ abi, manifest: line(name, "true"), isSaid: false })).toThrow("does not say so");
    expect(apkFile({ abi, manifest: line(name, "false"), isSaid: false })).not.toContain("OPEN");
  }
});

it("knows the way in for tests, and keeps none that hides it", () => {
  const door = '          A: http://schemas.android.com/apk/res/android:name(0x01010003)="expo.modules.muupush.Door"\n';
  expect(() => apkFile({ abi, manifest: door, isSaid: false })).toThrow("a way in for tests");
  expect(apkFile({ abi: "x86_64", manifest: door, isSaid: true })).toContain("OPEN");
});
