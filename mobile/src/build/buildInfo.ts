/**
 * What a build says about itself, resolved in Node by app.config.ts.
 *
 * The environment overrides every value, because a fork must be able to use
 * its own name, identifier and repository without patching code.
 */

/** Upstream Muu: what a plain build links as its source. */
export const DEFAULT_SOURCE_URL = "https://github.com/GrupoNU/muu";

/** A placeholder nobody can publish: the real id is the publisher's. */
export const DEFAULT_APP_ID = "com.example.muu";
export const DEFAULT_APP_NAME = "Muu";
/**
 * The name a build with the placeholder id gives a server. A server keeps the
 * name "Muu" for the app with the published id, and refuses it to any other.
 */
export const PLACEHOLDER_CLIENT_NAME = "Test build";

export interface BuildInfo {
  readonly appId: string;
  readonly appName: string;
  /** What the app calls itself when it signs in; the page shows it in quotation marks. */
  readonly clientName: string;
  /** A git commit, or "dev" when none is known. */
  readonly commit: string;
  readonly sourceUrl: string;
  /** Made to be looked into: nobody's mail goes in it, and it says so on the screen. */
  readonly isOpen: boolean;
}

/** Those that open a build: its files can be read, it speaks without encryption, it has the code of a check, or a way in for tests. */
const OPENS = ["MUU_OPEN_BUILD", "EXPO_PUBLIC_MUU_STORE_CHECK", "EXPO_PUBLIC_MUU_ENGINE_CHECK", "EXPO_PUBLIC_MUU_TEST_TUNNEL", "MUU_PUSH_DOOR"];

export const isOpenBuild = (env: Readonly<Record<string, string | undefined>>): boolean => OPENS.some((name) => (env[name] ?? "") !== "");

export function resolveBuildInfo(
  env: Readonly<Record<string, string | undefined>>,
  gitCommit: () => string,
): BuildInfo {
  const appId = resolveAppId(env.MUU_APP_ID);
  const appName = env.MUU_APP_NAME?.trim() || DEFAULT_APP_NAME;
  return {
    appId,
    appName,
    clientName: env.MUU_CLIENT_NAME?.trim() || (appId === DEFAULT_APP_ID ? PLACEHOLDER_CLIENT_NAME : appName),
    commit: resolveCommit(env.MUU_COMMIT, gitCommit),
    sourceUrl: resolveSourceUrl(env.MUU_SOURCE_URL),
    isOpen: isOpenBuild(env),
  };
}

/**
 * Both platforms take a reverse-DNS name, and the device session uses it as a
 * URI scheme too, so the grammar is the strictest of the three: lowercase
 * segments of letters and digits, at least two of them, 64 characters at most.
 */
export function resolveAppId(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (value === "") return DEFAULT_APP_ID;
  if (value.length > 64 || !/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(value)) {
    throw new Error(`MUU_APP_ID ${JSON.stringify(value)} is not a valid application id`);
  }
  return value;
}

export function resolveCommit(raw: string | undefined, gitCommit: () => string): string {
  const value = (raw ?? "").trim();
  if (value !== "" && value !== "unknown") return value;
  try {
    return gitCommit().trim() || "dev";
  } catch {
    return "dev";
  }
}

/** An https repository URL, without credentials, query or fragment. */
export function resolveSourceUrl(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (value === "") return DEFAULT_SOURCE_URL;
  const match = /^(https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[^\s?#@]*[^\s?#@/])\/*$/.exec(value);
  if (match?.[1] === undefined) {
    throw new Error(`MUU_SOURCE_URL ${JSON.stringify(value)} is not a repository URL`);
  }
  return match[1];
}

/** The page with the exact source of a build; the repository when unknown. */
export function sourceLink(info: Pick<BuildInfo, "commit" | "sourceUrl">): string {
  return /^[0-9a-f]{7,40}$/.test(info.commit)
    ? `${info.sourceUrl}/tree/${info.commit}`
    : info.sourceUrl;
}
