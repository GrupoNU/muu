import Foundation

/// RFC 4648 §5, without padding. Byte by byte as Base64Url.kt reads it.
enum Base64Url {
  static func encode(_ bytes: Data) -> String {
    bytes.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  /// Nil for what is not it, whole.
  static func decode(_ text: String) -> Data? {
    guard text.utf8.allSatisfy({ isLetter($0) }), text.utf8.count % 4 != 1 else { return nil }
    let common = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let whole = common + String(repeating: "=", count: (4 - common.utf8.count % 4) % 4)
    // Written again it has to be the same: bits that say nothing are not ignored.
    guard let bytes = Data(base64Encoded: whole), encode(bytes) == text else { return nil }
    return bytes
  }

  private static func isLetter(_ byte: UInt8) -> Bool {
    (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte) || (0x30...0x39).contains(byte) || byte == 0x2D || byte == 0x5F
  }
}
