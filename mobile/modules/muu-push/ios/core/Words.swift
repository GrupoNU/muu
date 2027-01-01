import Foundation

/// What a stranger wrote, on the way to somebody's lock screen: one line, without what turns
/// text around or hides it, and never longer than what fits.
enum Words {
  static func line(_ text: String?, most: Int = 240) -> String {
    var out = String.UnicodeScalarView()
    var size = 0
    var isGap = false
    for letter in (text ?? "").unicodeScalars {
      if isInvisible(letter) { continue }
      if isSpace(letter) {
        isGap = size > 0
        continue
      }
      let more = (isGap ? 1 : 0) + UTF16.width(letter)
      if size + more > most {
        out.append("…")
        break
      }
      if isGap { out.append(" ") }
      isGap = false
      out.append(letter)
      size += more
    }
    return String(out)
  }

  /// The name, or the address: when there is no name, or the name is trying to pass for an address.
  static func sender(_ name: String?, _ email: String?) -> String {
    let address = line(email, most: 254)
    let shown = line(name, most: 80)
    let isPassing = shown.contains("@") && shown.caseInsensitiveCompare(address) != .orderedSame
    return shown.isEmpty || isPassing ? (address.isEmpty ? shown : address) : shown
  }

  private static func isSpace(_ letter: Unicode.Scalar) -> Bool {
    switch letter.properties.generalCategory {
    case .control, .spaceSeparator, .lineSeparator, .paragraphSeparator: return true
    default: return false
    }
  }

  /// Marks of direction, joiners of nothing, tags and what has no character.
  private static func isInvisible(_ letter: Unicode.Scalar) -> Bool {
    switch letter.properties.generalCategory {
    // The joiners that some writing and the drawings made of several need.
    case .format: return letter.value != 0x200C && letter.value != 0x200D
    case .surrogate, .privateUse: return true
    default: return false
    }
  }
}
