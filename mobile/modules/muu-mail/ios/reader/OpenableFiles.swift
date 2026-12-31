import Foundation
import UniformTypeIdentifiers

/// What the system's viewer shows at one tap. The rest is only shared.
///
/// The lists are the ones of packages/core/src/mail/openingFiles.ts, which says why;
/// a test there compares them. They are here too because this is where the file
/// leaves the app, with the type iOS gives it.
enum OpenableFiles {
  private static let neverOpened: Set<String> = [
    "htm", "html", "xhtml", "xht", "shtml", "shtm", "phtml", "php", "asp", "aspx", "jsp", "cfm", "htc", "hta",
    "mht", "mhtml", "webarchive", "maff", "svg", "svgz", "xml", "xsl", "xslt", "xul", "xaml", "wml", "rss",
    "atom", "rdf", "swf", "js", "mjs", "css", "json", "eml", "msg", "url", "webloc", "desktop", "website",
    "lnk", "apk", "apks", "xapk", "apkm", "aab", "dex", "jar", "mobileconfig", "cer", "crt", "der", "pem",
    "p12", "pfx", "ovpn",
  ]

  private static let openedTypes: Set<String> = [
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/heic", "image/heif",
    "image/avif", "image/tiff", "application/pdf", "text/plain", "text/csv", "text/comma-separated-values",
    "text/calendar", "text/x-vcard", "text/vcard", "application/rtf", "text/rtf", "application/msword",
    "application/vnd.ms-excel", "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation", "application/zip", "application/x-7z-compressed",
    "application/rar", "application/vnd.rar", "application/x-rar-compressed",
  ]

  private static let openedFamilies = ["audio/", "video/"]

  private static func isOpened(_ ending: String, _ type: String) -> Bool {
    let type = type.lowercased()
    return !neverOpened.contains(ending.lowercased())
      && (openedTypes.contains(type) || openedFamilies.contains { type.hasPrefix($0) })
  }

  /// The type is the one of the file's name, as the system's viewer will take it. What has no ending,
  /// or one that the system does not know, is only shared, whatever the sender calls it: the viewer
  /// takes no word for what a file is, and may look inside and draw a page.
  static func isOpened(named name: String) -> Bool {
    let ending = (name as NSString).pathExtension
    guard !ending.isEmpty, let type = UTType(filenameExtension: ending.lowercased())?.preferredMIMEType else { return false }
    return isOpened(ending, type)
  }
}
