import Foundation

/// What a picture says of itself in its first bytes, before anything draws it.
///
/// A few kilobytes can ask for gigabytes when they are drawn. This reads a dozen bytes of the
/// header, as ImageSize.kt, and no decoder sees the file before. What it does not know is not
/// given to one: the system would draw many kinds more, and each is code of somebody else.
struct PictureSize: Equatable {
  /// A phone's camera takes 12 or 16 million. Each one is four bytes once drawn.
  static let most = 17_000_000
  /// All the pictures of a message together.
  static let mostOfMessage = 50_000_000

  let type: String
  let pixels: Int

  /// Nil for anything that is not a PNG, JPEG, GIF or WebP.
  static func of(_ data: Data) -> PictureSize? {
    var reader = Reader(data)
    // Nil also when it is shorter than its own header.
    return try? reader.picture()
  }

  private struct Short: Error {}

  private struct Reader {
    private let data: Data
    private var at = 0

    init(_ data: Data) { self.data = data }

    private mutating func byte() throws -> Int {
      guard at >= 0, at < data.count else { throw Short() }
      defer { at += 1 }
      return Int(data[data.startIndex + at])
    }

    private mutating func skip(_ count: Int) { at += count }

    private mutating func big(_ bytes: Int) throws -> Int {
      var value = 0
      for _ in 0..<bytes { value = value << 8 | (try byte()) }
      return value
    }

    private mutating func little(_ bytes: Int) throws -> Int {
      var value = 0
      for i in 0..<bytes { value |= try byte() << (8 * i) }
      return value
    }

    private mutating func word() throws -> String {
      var word = ""
      for _ in 0..<4 { word.unicodeScalars.append(Unicode.Scalar(UInt8(try byte()))) }
      return word
    }

    /// One that says it has none is not one that can be trusted.
    private func area(_ width: Int, _ height: Int) -> Int? {
      if width <= 0 || height <= 0 { return nil }
      return width > most || height > most ? Int.max : width * height
    }

    mutating func picture() throws -> PictureSize? {
      let head = data.prefix(12)
      guard head.count == 12 else { return nil }
      func starts(_ bytes: [UInt8]) -> Bool { head.starts(with: bytes) }
      func made(_ type: String, _ pixels: Int?) -> PictureSize? { pixels.map { PictureSize(type: type, pixels: $0) } }
      if starts([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        at = 12
        guard try word() == "IHDR" else { return nil }
        return made("image/png", area(try big(4), try big(4)))
      }
      if starts(Array("GIF87a".utf8)) || starts(Array("GIF89a".utf8)) {
        at = 6
        return made("image/gif", try gif())
      }
      if starts(Array("RIFF".utf8)), head.suffix(4).elementsEqual(Array("WEBP".utf8)) {
        at = 12
        return made("image/webp", try webp())
      }
      if starts([0xFF, 0xD8, 0xFF]) {
        at = 2
        return made("image/jpeg", try jpeg())
      }
      return nil
    }

    /// The first picture may be larger than the screen it is for, and then the screen grows.
    private mutating func gif() throws -> Int? {
      let (width, height) = (try little(2), try little(2))
      let colors = try byte()
      skip(2 + (colors & 0x80 != 0 ? 3 << ((colors & 7) + 1) : 0))
      for _ in 0..<10_000 {
        switch try byte() {
        case 0x2C:
          let (left, top) = (try little(2), try little(2))
          return area(max(width, left + (try little(2))), max(height, top + (try little(2))))
        case 0x21:
          skip(1)
          var block = try byte()
          while block > 0 {
            skip(block)
            block = try byte()
          }
        default: return nil
        }
      }
      return nil
    }

    private mutating func webp() throws -> Int? {
      let kind = try word()
      skip(4)
      switch kind {
      case "VP8X":
        skip(4)
        return area(try little(3) + 1, try little(3) + 1)
      case "VP8L":
        guard try byte() == 0x2F else { return nil }
        let bits = try little(4)
        return area((bits & 0x3FFF) + 1, (bits >> 14 & 0x3FFF) + 1)
      case "VP8 ":
        skip(3)
        guard try little(3) == 0x2A019D else { return nil }
        return area(try little(2) & 0x3FFF, try little(2) & 0x3FFF)
      default: return nil
      }
    }

    /// Goes from mark to mark, up to the first that has the size.
    private mutating func jpeg() throws -> Int? {
      for _ in 0..<1000 {
        guard try byte() == 0xFF else { return nil }
        var mark = try byte()
        while mark == 0xFF { mark = try byte() }
        switch mark {
        case 0xC4, 0xC8, 0xCC: break
        case 0xC0...0xCF:
          skip(3)
          let height = try big(2)
          return area(try big(2), height)
        case 0x01, 0xD0...0xD8: continue
        case 0xD9, 0xDA: return nil
        default: break
        }
        let length = try big(2)
        guard length >= 2 else { return nil }
        skip(length - 2)
      }
      return nil
    }
  }
}
