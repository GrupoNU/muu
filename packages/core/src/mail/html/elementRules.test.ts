import { describe, expect, it } from "vitest";

import { ImageLedger, keepsCite, linkKind, type ImageRules } from "./elementRules";

const rules = (change: Partial<ImageRules> = {}): ImageRules => ({
  allowRemoteImages: true,
  proxiedUrlFor: () => "/proxy?1",
  inlineImageFor: () => "own:1",
  accepts: {
    proxied: (value) => value.startsWith("/proxy?"),
    inline: (value) => value.startsWith("own:"),
  },
  ...change,
});

describe("a link", () => {
  it.each([
    ["https://example.com/a", "web"],
    ["mailto:ana@example.com", "app"],
    ["tel:+5493420000000", "app"],
    ["jav\tascript:alert(1)", "none"],
    ["intent://example.com#Intent;scheme=https;end", "none"],
    ["content://com.example.muu/file", "none"],
    ["file:///data/data", "none"],
    ["/pay", "none"],
    ["#top", "none"],
  ])("%s goes to %s", (href, kind) => {
    expect(linkKind(href)).toBe(kind);
  });

  it("keeps only a web address in cite", () => {
    expect(keepsCite("https://example.com")).toBe(true);
    expect(keepsCite("mailto:ana@example.com")).toBe(false);
  });
});

describe("an image", () => {
  it("never shows a remote address as the sender wrote it", () => {
    const ledger = new ImageLedger(rules());
    expect(ledger.resolve("https://EXAMPLE.com:443/a.png")).toBe("/proxy?1");
    expect(ledger.remoteUrls).toEqual(["https://example.com/a.png"]);
    expect(ledger.blocked).toBe(0);
  });

  it("stays blocked when nobody asked for it, and is still counted and listed", () => {
    const ledger = new ImageLedger(rules({ allowRemoteImages: false }));
    expect(ledger.resolve("https://example.com/a.png")).toBeUndefined();
    expect(ledger.remoteUrls).toHaveLength(1);
    expect(ledger.blocked).toBe(1);
  });

  it("does not take the resolver's word", () => {
    const ledger = new ImageLedger(
      rules({ proxiedUrlFor: () => "https://evil.example/a", inlineImageFor: () => "https://evil.example/b" }),
    );
    expect(ledger.resolve("https://example.com/a.png")).toBeUndefined();
    expect(ledger.resolve("cid:logo@x")).toBeUndefined();
    expect([ledger.blocked, ledger.droppedInline]).toEqual([1, 1]);
  });

  it("asks for an inline image by its normalized id, once", () => {
    const ledger = new ImageLedger(rules());
    expect(ledger.resolve("cid:%3Clogo@x%3E")).toBe("own:1");
    expect(ledger.resolve("cid:logo@x")).toBe("own:1");
    expect(ledger.inlineCids).toEqual(["logo@x"]);
  });

  it("refuses any other scheme", () => {
    const ledger = new ImageLedger(rules());
    for (const src of ["data:image/svg+xml;base64,AA", "file:///x", "/a.png", "blob:x"]) {
      expect(ledger.resolve(src)).toBeUndefined();
    }
    expect(ledger.blocked).toBe(4);
  });
});
