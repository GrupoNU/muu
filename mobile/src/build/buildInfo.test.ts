import {
  DEFAULT_APP_ID,
  DEFAULT_SOURCE_URL,
  resolveAppId,
  resolveBuildInfo,
  resolveCommit,
  resolveSourceUrl,
  sourceLink,
} from "./buildInfo";

describe("the build settings", () => {
  it("defaults to the placeholder id and to upstream", () => {
    expect(resolveBuildInfo({}, () => "abc1234\n")).toEqual({
      appId: DEFAULT_APP_ID,
      appName: "Muu",
      clientName: "Test build",
      commit: "abc1234",
      sourceUrl: DEFAULT_SOURCE_URL,
      isOpen: false,
    });
    expect(DEFAULT_APP_ID).toBe("com.example.muu");
  });

  it("is open with any of what opens it, and with nothing else", () => {
    for (const name of ["MUU_OPEN_BUILD", "EXPO_PUBLIC_MUU_STORE_CHECK", "EXPO_PUBLIC_MUU_ENGINE_CHECK", "EXPO_PUBLIC_MUU_TEST_TUNNEL", "MUU_PUSH_DOOR"]) {
      expect(resolveBuildInfo({ [name]: "1" }, () => "abc1234").isOpen).toBe(true);
      expect(resolveBuildInfo({ [name]: "" }, () => "abc1234").isOpen).toBe(false);
    }
  });

  it("lets a build bring its own id, and refuses a malformed one", () => {
    expect(resolveAppId("org.example.mail")).toBe("org.example.mail");
    for (const bad of ["muu", "Org.Example", "org..x", "org.1x", "a b.c", `a.${"b".repeat(70)}`]) {
      expect(() => resolveAppId(bad)).toThrow();
    }
  });

  it("does not call itself by the published app's name with a placeholder id", () => {
    const named = (env: Record<string, string>) => resolveBuildInfo(env, () => "x").clientName;
    expect(named({ MUU_APP_NAME: "Example Mail" })).toBe("Test build");
    expect(named({ MUU_APP_NAME: "Example Mail", MUU_APP_ID: "org.example.mail" })).toBe("Example Mail");
    expect(named({ MUU_CLIENT_NAME: "Other" })).toBe("Other");
  });

  it("prefers the given commit and survives a source tree without git", () => {
    const noGit = (): string => {
      throw new Error("no git");
    };
    expect(resolveCommit("deadbeef", noGit)).toBe("deadbeef");
    expect(resolveCommit("unknown", noGit)).toBe("dev");
  });

  it("only accepts a plain https repository as the source", () => {
    expect(resolveSourceUrl("https://git.example.com/me/fork/")).toBe(
      "https://git.example.com/me/fork",
    );
    for (const bad of [
      "http://example.com/a",
      "https://example.com",
      "https://u:p@example.com/a",
      "https://example.com/a?b",
      "javascript:alert(1)",
    ]) {
      expect(() => resolveSourceUrl(bad)).toThrow();
    }
  });

  it("links the exact commit, and the repository when there is none", () => {
    expect(sourceLink({ commit: "abc1234", sourceUrl: DEFAULT_SOURCE_URL })).toBe(
      `${DEFAULT_SOURCE_URL}/tree/abc1234`,
    );
    expect(sourceLink({ commit: "dev", sourceUrl: DEFAULT_SOURCE_URL })).toBe(DEFAULT_SOURCE_URL);
  });
});
