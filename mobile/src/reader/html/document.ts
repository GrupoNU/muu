import { IMAGE_ORIGIN } from "./addresses";

/**
 * The document the WebView shows: layer 3 of the three.
 *
 * The policy goes in it, before anything a stranger wrote, and again as a header
 * (MailWebView.kt), where it can also ask for a sandbox. Nothing loads but the
 * images, from an address that only the app answers; what they really are, and
 * the signed address of each, is never in the document.
 */
export const DOCUMENT_POLICY = [
  "default-src 'none'",
  `img-src ${IMAGE_ORIGIN}`,
  "style-src 'unsafe-inline'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export interface DocumentColors {
  readonly background: string;
  readonly text: string;
  readonly muted: string;
  readonly line: string;
  readonly field: string;
  readonly link: string;
}

export interface DocumentOptions {
  /** The quoted tail, when it is shown: it is not in the document otherwise. */
  readonly quoted?: string | undefined;
  readonly dark: boolean;
  readonly colors: DocumentColors;
}

/**
 * `html` is what sanitizeForPhone returned, or a half of it.
 *
 * Mail is written for a page 600 pixels wide. Everything that can become
 * narrower does, so that the text keeps its size: that is what the `!important`
 * rules are for, and no message can have one of its own (sanitize.ts). What
 * cannot, such as a table of twelve columns, makes the whole page smaller until
 * it fits, down to half, and from there on it scrolls sideways.
 */
export function mailDocument(html: string, { quoted = "", dark, colors }: DocumentOptions): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${DOCUMENT_POLICY}">` +
    '<meta name="referrer" content="no-referrer">' +
    '<meta name="format-detection" content="telephone=no,date=no,address=no,email=no">' +
    '<meta name="viewport" content="width=device-width, minimum-scale=0.5">' +
    `<style>
:root { color-scheme: ${dark ? "dark" : "light"}; }
html, body { margin: 0; padding: 0; background: ${colors.background}; }
body { padding: 2px 16px 4px; color: ${colors.text}; font: 15.5px/1.55 -apple-system, Roboto, sans-serif; overflow-wrap: break-word; }
* { max-width: 100% !important; min-width: 0 !important; box-sizing: border-box; }
img { border: 0; }
img:not([src]) { display: inline-block; overflow: hidden; font-size: 13px; color: ${colors.muted}; min-width: 24px !important; min-height: 20px; background: ${colors.field}; border: 1px dashed ${colors.muted}; border-radius: 4px; }
a { color: ${colors.link}; }
p { margin: 0 0 12px; }
blockquote { margin: 8px 0; padding-left: 12px; border-left: 3px solid ${colors.line}; color: ${colors.muted}; }
pre { white-space: pre-wrap; }
hr { border: 0; border-top: 1px solid ${colors.line}; }
mark { background: ${colors.field}; color: inherit; }
.muu-quoted { margin-top: 12px; padding-top: 8px; border-top: 1px solid ${colors.line}; color: ${colors.muted}; }
</style></head><body>` +
    html +
    (quoted === "" ? "" : `<div class="muu-quoted">${quoted}</div>`) +
    "</body></html>"
  );
}
