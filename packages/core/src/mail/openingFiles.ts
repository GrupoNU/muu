/**
 * What may be handed to another app at one tap, and what may only be shared.
 *
 * An attached web page is the usual way past a mail reader: it is not run here,
 * it is opened, and the browser runs it, with a sign-in page that seems to come
 * from the message. SVG is a web page too, and so are several others.
 *
 * It says which kinds ARE opened. The rest, and whatever nobody thought of,
 * is only shared. The Android half holds the same lists and has the last word
 * (mobile/modules/muu-mail, OpenableFiles.kt); a test keeps them equal.
 *
 * It is not the list of blocked extensions (blockedExtensions.ts): those are
 * not even downloaded, here, on the web and in the server.
 */

/** Pages and drawings with programs, certificates and settings the system would install, shortcuts, whole messages. */
export const NEVER_OPENED: readonly string[] = [
  "htm", "html", "xhtml", "xht", "shtml", "shtm", "phtml", "php", "asp", "aspx", "jsp", "cfm", "htc", "hta",
  "mht", "mhtml", "webarchive", "maff", "svg", "svgz", "xml", "xsl", "xslt", "xul", "xaml", "wml", "rss", "atom", "rdf",
  "swf", "js", "mjs", "css", "json", "eml", "msg", "url", "webloc", "desktop", "website", "lnk",
  "apk", "apks", "xapk", "apkm", "aab", "dex", "jar", "mobileconfig", "cer", "crt", "der", "pem", "p12", "pfx", "ovpn",
];

/** By the type the other app would be given. */
export const OPENED_TYPES: readonly string[] = [
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/heic", "image/heif", "image/avif", "image/tiff",
  "application/pdf", "text/plain", "text/csv", "text/comma-separated-values", "text/calendar", "text/x-vcard", "text/vcard",
  "application/rtf", "text/rtf", "application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/zip", "application/x-7z-compressed", "application/rar", "application/vnd.rar", "application/x-rar-compressed",
];

/** Any of these: nothing in them runs. */
export const OPENED_FAMILIES: readonly string[] = ["audio/", "video/"];

/** Whether a file with this ending and this type, the one Android gives it, is opened. */
export function isOpened(extension: string | undefined, type: string): boolean {
  const known = type.toLowerCase().split(";")[0]?.trim() ?? "";
  return (
    !NEVER_OPENED.includes((extension ?? "").toLowerCase()) &&
    (OPENED_TYPES.includes(known) || OPENED_FAMILIES.some((family) => known.startsWith(family)))
  );
}
