import Foundation

/// What another app asks to be written: any app of the phone can ask, so nothing in it is believed.
/// As src/compose/arrivals.ts reads it. The words are as they came, and no more of them than fit.
struct Arrival: Codable, Equatable {
  struct File: Codable, Equatable {
    /// `here`, or why it is not: `tooLarge`, `noRoom`, `unreadable`.
    var state: String
    /// What the other app says.
    var name: String
    var type: String
    var size: Int64
    var path: String
  }

  /// So many waiting at once: whoever asks without stopping does not fill the phone.
  static let mostWaiting = 5
  /// Nobody opened it in this long: it was not wanted.
  static let keptFor: Int64 = 24 * 60 * 60 * 1000
  static let mostFiles = 30
  static let mostText = 200_000
  static let mostLine = 10_000
  /// For all the files of one. No server of ours takes more. As MOST_BYTES in src/compose/writing.ts.
  static let mostBytes: Int64 = 50_000_000

  let id: String
  let at: Int64
  var link = ""
  var to: [String] = []
  var cc: [String] = []
  var bcc: [String] = []
  var subject = ""
  var text = ""
  var files: [File] = []
  /// Files that were named and are not taken.
  var refused = 0
  /// Something did not fit.
  var cut = false

  mutating func upTo(_ text: String, _ most: Int) -> String {
    if text.utf16.count <= most { return text }
    cut = true
    return String(decoding: Array(text.utf16.prefix(most)), as: UTF16.self)
  }

  func isOnTime(_ now: Int64) -> Bool { (0...Self.keptFor).contains(now - at) }
}
