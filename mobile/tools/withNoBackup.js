const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const { AndroidConfig, withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

/**
 * Nothing of the app goes into a backup.
 *
 * `allowBackup: false` is not enough: from Android 12, an app that targets it
 * still has its files copied when somebody moves to a new phone. The keys do
 * not travel, so all that would arrive is sessions that cannot be used.
 */
const DOMAINS = ["root", "file", "database", "sharedpref", "external", "device_root", "device_file", "device_database", "device_sharedpref"];
const exclude = DOMAINS.map((domain) => `    <exclude domain="${domain}" path="." />`).join("\n");
const RULES = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
${exclude}
  </cloud-backup>
  <device-transfer>
${exclude}
  </device-transfer>
</data-extraction-rules>
`;

module.exports = (config) =>
  withDangerousMod(
    withAndroidManifest(config, (mod) => {
      const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
      app.$["android:dataExtractionRules"] = "@xml/no_backup";
      // Only with encryption. Said, and not left out: an android/ that a test build generated
      // before would keep its own word (tools/test-tunnel/withTunnel.js).
      if (!process.env.EXPO_PUBLIC_MUU_TEST_TUNNEL) app.$["android:usesCleartextTraffic"] = "false";
      return mod;
    }),
    [
      "android",
      (mod) => {
        const folder = join(mod.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "no_backup.xml"), RULES);
        return mod;
      },
    ],
  );
