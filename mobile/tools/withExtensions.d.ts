import type { ExpoConfig } from "expo/config";

interface Extensions {
  /** The one of the notices. */
  readonly push: boolean;
  /** The share sheet. */
  readonly share: boolean;
}

declare function withExtensions(config: ExpoConfig, options: Extensions): ExpoConfig;
declare namespace withExtensions {
  function appExtensions(
    appId: string,
    options: Extensions,
  ): readonly { readonly targetName: string; readonly bundleIdentifier: string; readonly entitlements: Readonly<Record<string, readonly string[]>> }[];
}
export = withExtensions;
