const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const { withDangerousMod } = require("expo/config-plugins");

const { group, name, version, sha256 } = require("./openssl.json");

/**
 * The encryption of the mail on the phone rests on a library that somebody else built.
 * Gradle takes that file and no other (docs/specs/L2-mobile-store.md §3.3). Everything
 * else is as trusted as it was.
 */
const others = `^(?!${group.replaceAll(".", "[.]")}$).*$`;
const artifacts = Object.entries(sha256)
  .map(([file, digest]) => `        <artifact name="${file}">\n          <sha256 value="${digest}" origin="tools/openssl.json"/>\n        </artifact>`)
  .join("\n");
const METADATA = `<?xml version="1.0" encoding="UTF-8"?>
<verification-metadata xmlns="https://schema.gradle.org/dependency-verification" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="https://schema.gradle.org/dependency-verification https://schema.gradle.org/dependency-verification/dependency-verification-1.3.xsd">
  <configuration>
    <verify-metadata>true</verify-metadata>
    <verify-signatures>false</verify-signatures>
    <trusted-artifacts>
      <trust group="${others}" regex="true"/>
    </trusted-artifacts>
  </configuration>
  <components>
    <component group="${group}" name="${name}" version="${version}">
${artifacts}
    </component>
  </components>
</verification-metadata>
`;

module.exports = (config) =>
  withDangerousMod(config, [
    "android",
    (mod) => {
      const folder = join(mod.modRequest.platformProjectRoot, "gradle");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "verification-metadata.xml"), METADATA);
      return mod;
    },
  ]);
