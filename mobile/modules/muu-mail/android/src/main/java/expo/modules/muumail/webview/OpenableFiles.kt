package expo.modules.muumail.webview

/**
 * What is handed to another app at one tap. The rest is only shared.
 *
 * The lists are the ones of packages/core/src/mail/openingFiles.ts, which says why;
 * a test there compares both. They are here too because this is where the file
 * leaves the app, with the type Android gives it.
 */
private val NEVER_OPENED = setOf(
  "htm", "html", "xhtml", "xht", "shtml", "shtm", "phtml", "php", "asp", "aspx", "jsp", "cfm", "htc", "hta",
  "mht", "mhtml", "webarchive", "maff", "svg", "svgz", "xml", "xsl", "xslt", "xul", "xaml", "wml", "rss",
  "atom", "rdf", "swf", "js", "mjs", "css", "json", "eml", "msg", "url", "webloc", "desktop", "website",
  "lnk", "apk", "apks", "xapk", "apkm", "aab", "dex", "jar", "mobileconfig", "cer", "crt", "der", "pem",
  "p12", "pfx", "ovpn"
)

private val OPENED_TYPES = setOf(
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/heic", "image/heif",
  "image/avif", "image/tiff", "application/pdf", "text/plain", "text/csv", "text/comma-separated-values",
  "text/calendar", "text/x-vcard", "text/vcard", "application/rtf", "text/rtf", "application/msword",
  "application/vnd.ms-excel", "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation", "application/zip", "application/x-7z-compressed",
  "application/rar", "application/vnd.rar", "application/x-rar-compressed"
)

private val OPENED_FAMILIES = listOf("audio/", "video/")

internal fun isOpened(extension: String, type: String): Boolean =
  extension.lowercase() !in NEVER_OPENED &&
    (type.lowercase() in OPENED_TYPES || OPENED_FAMILIES.any { type.lowercase().startsWith(it) })
