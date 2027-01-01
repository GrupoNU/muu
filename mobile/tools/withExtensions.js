const { mkdirSync, readdirSync, writeFileSync } = require("node:fs");
const { join, posix } = require("node:path");

const { withDangerousMod, withEntitlementsPlist, withInfoPlist, withXcodeProject } = require("expo/config-plugins");
const plist = require("@expo/plist").default;

const MODULES = join(__dirname, "..", "modules");
/** What seals, and nothing of what signs in: an extension has neither the keys nor the code for it. */
const device = (name) => `muu-device/ios/device/${name}.swift`;
const KEYS = ["DeviceFailure", "EnclaveKeys", "Latch", "PrivateFolder", "SealingKeys"].map(device);
/** What Muu is offered for. More than these it is not, as no message of ours takes more files (Arrival.swift). */
const SHARED = {
  NSExtensionActivationSupportsText: true,
  NSExtensionActivationSupportsWebURLWithMaxCount: 10,
  NSExtensionActivationSupportsImageWithMaxCount: 30,
  NSExtensionActivationSupportsMovieWithMaxCount: 30,
  NSExtensionActivationSupportsFileWithMaxCount: 30,
};
/** What a program that looks at dates and sizes of its own files has to say of itself, and one that asks for the room that is left. */
const TIMES = { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp", NSPrivacyAccessedAPITypeReasons: ["C617.1"] };
const ROOM = { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryDiskSpace", NSPrivacyAccessedAPITypeReasons: ["E174.1"] };
const privacyOf = (used) => ({
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [],
  NSPrivacyAccessedAPITypes: used,
});

/**
 * The programs that iOS runs next to the app (docs/specs/L2-push.md §6.11). Each one has a group of its
 * own, that it shares with the app and not with any other, and nothing else of the app's: no library,
 * no JavaScript, and not the Keychain of the app.
 *
 * Their code is in modules/, in folders that know nothing of Expo.
 */
function extensionsOf(appId, { push, share }) {
  return [
    ...(push
      ? [
          {
            name: "MuuNotices",
            id: `${appId}.notices`,
            group: pushGroup(appId),
            uses: [TIMES],
            code: ["muu-push/ios/core", "muu-push/ios/service", ...KEYS],
            info: {
              NSExtension: { NSExtensionPointIdentifier: "com.apple.usernotifications.service", NSExtensionPrincipalClass: "$(PRODUCT_MODULE_NAME).NotificationService" },
              MuuPushGroup: pushGroup(appId),
              MuuLater: later(appId),
            },
          },
        ]
      : []),
    ...(share
      ? [
          {
            name: "MuuShare",
            id: `${appId}.share`,
            group: shareGroup(appId),
            uses: [TIMES, ROOM],
            code: ["muu-write/ios/door", "muu-write/ios/share", ...["DeviceFailure", "Latch", "PrivateFolder"].map(device)],
            info: {
              NSExtension: {
                NSExtensionPointIdentifier: "com.apple.share-services",
                NSExtensionPrincipalClass: "ShareController",
                NSExtensionAttributes: { NSExtensionActivationRule: SHARED },
              },
              MuuShareGroup: shareGroup(appId),
            },
          },
        ]
      : []),
  ];
}

const pushGroup = (appId) => `group.${appId}.push`;
const shareGroup = (appId) => `group.${appId}.share`;
const later = (appId) => `${appId}.later`;

/** For app.config.ts to say to EAS, that makes their identifiers and profiles. */
const appExtensions = (appId, options) =>
  extensionsOf(appId, options).map(({ name, id, group }) => ({ targetName: name, bundleIdentifier: id, entitlements: { "com.apple.security.application-groups": [group] } }));

/** From ios/, where the project is. */
const swiftOf = (path) => {
  const names = path.endsWith(".swift") ? [""] : readdirSync(join(MODULES, path)).filter((name) => name.endsWith(".swift")).sort();
  return names.map((name) => posix.join("..", "modules", path, name));
};

const quoted = (text) => `"${text}"`;

/** The library adds each file once, and two programs may have the same one. */
function addCode(project, path, target, group) {
  const known = Object.entries(project.hash.project.objects.PBXFileReference).find(([, one]) => one.path?.replaceAll('"', "") === path);
  if (known === undefined) {
    project.addSourceFile(path, { target }, group);
    return;
  }
  const file = { uuid: project.generateUuid(), fileRef: known[0], basename: posix.basename(path), group: "Sources", target };
  project.addToPbxBuildFileSection(file);
  project.addToPbxSourcesBuildPhase(file);
}

/** One more program in the project, that the app carries inside. */
function addExtension(project, { name, id, code }, { deploymentTarget, teamId }) {
  const { objects } = project.hash.project;
  // `ios/` is from a build before, and has it.
  if (Object.values(objects.PBXNativeTarget).some((target) => target.name === quoted(name))) return;
  // Without these it says nothing and adds nothing.
  for (const section of ["PBXTargetDependency", "PBXContainerItemProxy"]) objects[section] ??= {};
  const app = project.getFirstTarget();
  const { uuid, pbxNativeTarget } = project.addTarget(name, "app_extension", name, id);
  project.addBuildPhase([], "PBXSourcesBuildPhase", "Sources", uuid);
  project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", uuid);
  project.addBuildPhase([], "PBXResourcesBuildPhase", "Resources", uuid);
  const group = project.addPbxGroup([], name, quoted("."));
  project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);
  for (const path of code.flatMap(swiftOf)) addCode(project, path, uuid, group.uuid);
  project.addResourceFile(posix.join(name, "PrivacyInfo.xcprivacy"), { target: uuid, lastKnownFileType: "text.xml" }, group.uuid);

  const list = objects.XCConfigurationList[pbxNativeTarget.buildConfigurationList];
  for (const { value } of list.buildConfigurations) {
    const configuration = objects.XCBuildConfiguration[value];
    const isDebug = configuration.name === "Debug";
    Object.assign(configuration.buildSettings, {
      APPLICATION_EXTENSION_API_ONLY: "YES",
      CLANG_ENABLE_MODULES: "YES",
      CODE_SIGN_ENTITLEMENTS: quoted(`${name}/${name}.entitlements`),
      CODE_SIGN_STYLE: "Automatic",
      ...(teamId === undefined ? {} : { DEVELOPMENT_TEAM: quoted(teamId) }),
      GENERATE_INFOPLIST_FILE: "NO",
      INFOPLIST_FILE: quoted(`${name}/Info.plist`),
      IPHONEOS_DEPLOYMENT_TARGET: deploymentTarget,
      SWIFT_OPTIMIZATION_LEVEL: isDebug ? quoted("-Onone") : quoted("-O"),
      ...(isDebug ? {} : { SWIFT_COMPILATION_MODE: "wholemodule" }),
      SWIFT_VERSION: "5.0",
      TARGETED_DEVICE_FAMILY: quoted("1,2"),
    });
  }
  // All of them in one place, and before the scripts that React Native and CocoaPods end with: after them,
  // Xcode finds that each waits for the other.
  const target = objects.PBXNativeTarget[app.uuid];
  const [copy] = target.buildPhases.filter(({ comment }) => comment === "Copy Files");
  const phases = target.buildPhases.filter(({ comment }) => comment !== "Copy Files");
  phases.splice(phases.findIndex(({ comment }) => comment === "Resources") + 1, 0, copy);
  target.buildPhases = phases;
  for (const key of Object.keys(objects.PBXCopyFilesBuildPhase)) if (!key.startsWith(copy.value)) delete objects.PBXCopyFilesBuildPhase[key];
}

/** What the app needs to talk to them, and they to be there. */
function withExtensions(config, options) {
  const appId = config.ios.bundleIdentifier;
  const all = extensionsOf(appId, options);
  config = withEntitlementsPlist(config, (mod) => {
    if (all.length > 0) mod.modResults["com.apple.security.application-groups"] = all.map(({ group }) => group);
    // Whoever signs for the store puts the other word, that is the one of its profile.
    if (options.push) mod.modResults["aps-environment"] = "development";
    return mod;
  });
  config = withInfoPlist(config, (mod) => {
    if (options.push) {
      Object.assign(mod.modResults, {
        MuuPushGroup: pushGroup(appId),
        MuuLater: later(appId),
        BGTaskSchedulerPermittedIdentifiers: [later(appId)],
        UIBackgroundModes: ["fetch", "remote-notification"],
      });
    }
    if (options.share) mod.modResults.MuuShareGroup = shareGroup(appId);
    return mod;
  });
  config = withDangerousMod(config, [
    "ios",
    (mod) => {
      for (const { name, group, uses, info } of all) {
        const folder = join(mod.modRequest.platformProjectRoot, name);
        mkdirSync(folder, { recursive: true });
        const about = {
          CFBundleDevelopmentRegion: "en",
          CFBundleDisplayName: config.name,
          CFBundleExecutable: "$(EXECUTABLE_NAME)",
          CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
          CFBundleInfoDictionaryVersion: "6.0",
          CFBundleLocalizations: ["en", "es"],
          CFBundleName: "$(PRODUCT_NAME)",
          CFBundlePackageType: "$(PRODUCT_BUNDLE_PACKAGE_TYPE)",
          // The app's own: the store takes no other.
          CFBundleShortVersionString: config.version,
          CFBundleVersion: config.ios.buildNumber ?? "1",
          ...info,
        };
        writeFileSync(join(folder, "Info.plist"), plist.build(about));
        writeFileSync(join(folder, `${name}.entitlements`), plist.build({ "com.apple.security.application-groups": [group] }));
        writeFileSync(join(folder, "PrivacyInfo.xcprivacy"), plist.build(privacyOf(uses)));
      }
      return mod;
    },
  ]);
  return withXcodeProject(config, (mod) => {
    for (const one of all) addExtension(mod.modResults, one, { deploymentTarget: config.ios.deploymentTarget, teamId: config.ios.appleTeamId });
    return mod;
  });
}

module.exports = Object.assign(withExtensions, { appExtensions });
