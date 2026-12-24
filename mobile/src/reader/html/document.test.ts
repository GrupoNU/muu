import { readFileSync } from "node:fs";
import { join } from "node:path";

import { IMAGE_ORIGIN } from "./addresses";
import { DOCUMENT_POLICY, mailDocument } from "./document";

const colors = { background: "#ffffff", text: "#2b2f3d", muted: "#5c6273", line: "#e3e6ef", field: "#eceff4", link: "#1857b3" };
const native = readFileSync(
  join(__dirname, "../../../modules/muu-mail/android/src/main/java/expo/modules/muumail/webview/MailWebView.kt"),
  "utf8",
);

describe("the document of a message", () => {
  const html = mailDocument("<p>Hola</p>", { dark: false, colors });

  it("says its policy before anything of the message, and nothing of it is open", () => {
    expect(html.indexOf(`content="${DOCUMENT_POLICY}"`)).toBeGreaterThan(0);
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<style"));
    expect(html.indexOf("<style")).toBeLessThan(html.indexOf("Hola"));
    expect(DOCUMENT_POLICY).toBe(
      "default-src 'none'; img-src data: https://image.invalid/; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'",
    );
  });

  it("agrees with the header, which adds what only a header can", () => {
    // The WebView is also attacked for real: modules/muu-mail/android-test.
    const literal = /CONTENT_SECURITY_POLICY =([\s\S]*?)\n\n/.exec(native.replaceAll("\r\n", "\n"))?.[1] ?? "";
    const header = [...literal.matchAll(/"([^"]*)"/g)].map((match) => match[1]).join("").replace("$IMAGES_URL", IMAGE_ORIGIN);
    expect(header).toBe(`${DOCUMENT_POLICY}; frame-ancestors 'none'; sandbox`);
    expect(native).toContain(`IMAGES_URL = "${IMAGE_ORIGIN}"`);
  });

  it("does not carry a quote nobody is looking at", () => {
    expect(html).not.toContain('class="muu-quoted"');
    expect(mailDocument("a", { dark: false, colors, quoted: "<p>b</p>" })).toContain('<div class="muu-quoted"><p>b</p></div>');
  });

  it("is dark all through on a dark screen", () => {
    expect(mailDocument("a", { dark: true, colors })).toContain("color-scheme: dark");
  });
});
