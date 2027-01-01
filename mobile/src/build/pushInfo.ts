/**
 * What a build needs for notices to reach it with the app closed, resolved in Node by
 * app.config.ts. Without it the app is the same one, and nothing arrives (docs/specs/L2-push.md
 * §10.8): whoever builds their own brings their own project and their own relay.
 */
export interface PushInfo {
  /** Of the relay: an origin, https. */
  readonly relay: string | undefined;
  readonly firebase: FirebaseProject | undefined;
  /** The relay has Apple's keys for this app: its iPhone half can have notices. */
  readonly apns: boolean;
  /** A way in for tests. */
  readonly hasDoor: boolean;
}

/** What Google calls this app. They are names and not secrets: every APK that uses Firebase has its own inside. */
export interface FirebaseProject {
  readonly app: string;
  readonly key: string;
  readonly project: string;
  readonly sender: string;
}

/** What the Firebase console gives, next to package.json and out of git. */
export const GOOGLE_SERVICES = "google-services.json";

export function resolvePush(env: Readonly<Record<string, string | undefined>>, appId: string, readFile: (path: string) => string | undefined): PushInfo {
  const said = (name: string): string | undefined => env[name]?.trim() || undefined;
  const relay = said("MUU_PUSH_RELAY");
  const path = said("MUU_GOOGLE_SERVICES");
  const text = readFile(path ?? GOOGLE_SERVICES);
  if (path !== undefined && text === undefined) throw new Error("MUU_GOOGLE_SERVICES names a file that is not there");
  const firebase = text === undefined ? undefined : projectOf(text, appId);
  const hasDoor = said("MUU_PUSH_DOOR") !== undefined;
  const apns = said("MUU_PUSH_APNS") !== undefined;
  if (apns && relay === undefined) throw new Error("MUU_PUSH_APNS is set and MUU_PUSH_RELAY is not");
  // With the door there is a way in that is not Google. And an app for iPhone alone needs none of it:
  // the one for Android made with the same settings says that it has no notices.
  if ((relay === undefined) !== (firebase === undefined) && !((hasDoor || apns) && relay !== undefined)) {
    // One without the other registers phones that nothing can reach.
    throw new Error(relay === undefined ? `${path ?? GOOGLE_SERVICES} is there and MUU_PUSH_RELAY is not` : `MUU_PUSH_RELAY is set and there is neither ${GOOGLE_SERVICES} nor MUU_PUSH_APNS`);
  }
  return { relay: relay === undefined ? undefined : relayOf(relay), firebase, apns, hasDoor };
}

function relayOf(text: string): string {
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d+)?$/.test(text)) throw new Error("MUU_PUSH_RELAY is not an https origin, such as https://relay.example.com");
  return text;
}

/** Nothing of the file is repeated in an error: it is somebody's own. */
function projectOf(text: string, appId: string): FirebaseProject {
  interface File {
    readonly project_info?: { readonly project_id?: unknown; readonly project_number?: unknown };
    readonly client?: readonly {
      readonly client_info?: { readonly mobilesdk_app_id?: unknown; readonly android_client_info?: { readonly package_name?: unknown } };
      readonly api_key?: readonly { readonly current_key?: unknown }[];
    }[];
  }
  let file: File;
  try {
    file = JSON.parse(text) as File;
  } catch {
    throw new Error("The file of the Firebase project is not JSON");
  }
  const client = file.client?.find((one) => one.client_info?.android_client_info?.package_name === appId);
  if (client === undefined) throw new Error(`The Firebase project does not have the app ${appId}`);
  const word = (value: unknown, name: string): string => {
    if (typeof value !== "string" || !/^[\w:.-]{1,200}$/.test(value)) throw new Error(`The file of the Firebase project has no ${name}`);
    return value;
  };
  return {
    app: word(client.client_info?.mobilesdk_app_id, "mobilesdk_app_id"),
    key: word(client.api_key?.[0]?.current_key, "current_key"),
    project: word(file.project_info?.project_id, "project_id"),
    sender: word(file.project_info?.project_number, "project_number"),
  };
}
