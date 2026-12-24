import { describe, expect, it } from "vitest";

import { BLOCKED_EXTENSIONS } from "./blockedExtensions";
import { isOpened, NEVER_OPENED, OPENED_FAMILIES, OPENED_TYPES } from "./openingFiles";

describe("opening a file at one tap", () => {
  it.each([
    ["pdf", "application/pdf"],
    ["JPG", "image/jpeg"],
    ["mp4", "video/mp4"],
    ["txt", "text/plain; charset=utf-8"],
    [undefined, "application/pdf"],
  ])(".%s as %s", (extension, type) => {
    expect(isOpened(extension, type)).toBe(true);
  });

  it.each([
    ["html", "text/html"],
    // Either of the two is enough.
    ["html", "image/png"],
    ["png", "text/html"],
    ["svg", "image/svg+xml"],
    ["dat", "image/svg+xml"],
    ["xhtml", "application/xhtml+xml"],
    ["mht", "message/rfc822"],
    ["cer", "application/x-x509-ca-cert"],
    ["xyz", "application/octet-stream"],
    ["", ""],
    ["apk", "application/vnd.android.package-archive"],
  ])("not .%s as %s", (extension, type) => {
    expect(isOpened(extension, type)).toBe(false);
  });

  it("opens no type a browser runs, and changes nothing of what is blocked everywhere", () => {
    for (const type of [...OPENED_TYPES, ...OPENED_FAMILIES]) expect(type).not.toMatch(/html|xml$|svg|script|multipart|rfc822|octet|android/);
    for (const extension of ["html", "htm", "svg", "xhtml", "mht", "xml"]) {
      expect(NEVER_OPENED).toContain(extension);
      expect(BLOCKED_EXTENSIONS).not.toContain(extension);
    }
  });
});
