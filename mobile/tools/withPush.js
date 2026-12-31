const { AndroidConfig, withAndroidManifest, withGradleProperties } = require("expo/config-plugins");

const OURS = "org.muu.push.";
const SERVICE = "expo.modules.muupush.GoogleService";
const DOOR = "expo.modules.muupush.Door";
const PROVIDER = "com.google.firebase.provider.FirebaseInitProvider";
/** Firebase does nothing by itself: not at the start, not in the background, and it counts nothing. */
const OFF = [
  "firebase_messaging_auto_init_enabled",
  "firebase_messaging_notification_delegation_enabled",
  "firebase_data_collection_default_enabled",
  "firebase_analytics_collection_enabled",
  "delivery_metrics_exported_to_big_query_enabled",
];

/**
 * What the native half of the notices needs of this build (src/build/pushInfo.ts,
 * modules/muu-push/android/build.gradle). `android/` may be from another build, that had more:
 * what is ours is taken away first.
 */
module.exports = (config, { firebase, hasDoor }) => {
  const properties = { "muu.push.firebase": String(firebase !== undefined), "muu.push.door": String(hasDoor) };
  config = withGradleProperties(config, (mod) => {
    mod.modResults = mod.modResults.filter((item) => item.type !== "property" || !(item.key in properties));
    for (const [key, value] of Object.entries(properties)) mod.modResults.push({ type: "property", key, value });
    return mod;
  });
  return withAndroidManifest(config, (mod) => {
    AndroidConfig.Manifest.ensureToolsAvailable(mod.modResults);
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    const without = (items = [], names) => items.filter(({ $ }) => !names.some((name) => $["android:name"].startsWith(name)));
    const data = without(app["meta-data"], [OURS, ...OFF]);
    app.service = without(app.service, [SERVICE]);
    app.receiver = without(app.receiver, [DOOR]);
    app.provider = without(app.provider, [PROVIDER]);
    if (firebase !== undefined) {
      const { app: id, key, project, sender } = firebase;
      // "n": a value that is all digits would be read as a number, and lose some.
      for (const [name, value] of Object.entries({ app: id, key, project, sender: `n${sender}` })) data.push({ $: { "android:name": OURS + name, "android:value": value } });
      for (const name of OFF) data.push({ $: { "android:name": name, "android:value": "false" } });
      app.service.push({
        $: { "android:name": SERVICE, "android:exported": "false" },
        "intent-filter": [{ action: [{ $: { "android:name": "com.google.firebase.MESSAGING_EVENT" } }] }],
      });
      app.provider.push({ $: { "android:name": PROVIDER, "android:authorities": "${applicationId}.firebaseinitprovider", "tools:node": "remove" } });
    }
    if (hasDoor) {
      app.receiver.push({ $: { "android:name": DOOR, "android:exported": "true", "android:permission": "android.permission.DUMP" } });
    }
    app["meta-data"] = data;
    return mod;
  });
};
