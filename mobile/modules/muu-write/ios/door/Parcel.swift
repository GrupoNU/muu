import CryptoKit
import Foundation

/// Files that go through a folder that is not only the app's, sealed with a key that is made for each time.
///
/// A file is blocks of `block` bytes, each with AES-256-GCM. Its key comes from that of the parcel and its
/// name, so the number of a block can be its nonce, and one in the place of another does not open. A
/// block says whether it is the last: one that was cut does not open either.
struct Parcel {
  static let block = 64 * 1024
  private static let tag = 16

  struct Damaged: Error {}
  struct TooLarge: Error {}
  struct NoRoom: Error {}

  /// 32 bytes.
  let key: Data

  init(key: Data) { self.key = key }
  init() { key = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) } }

  private func own(_ name: String) -> SymmetricKey {
    HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: key), salt: Data("muu.parcel.1".utf8), info: Data(name.utf8), outputByteCount: 32)
  }

  private static func nonce(_ number: UInt64) throws -> AES.GCM.Nonce {
    try AES.GCM.Nonce(data: Data(count: 4) + withUnsafeBytes(of: number.bigEndian) { Data($0) })
  }

  /// As many as there are, up to `count`: a file may give fewer each time.
  private static func read(_ from: FileHandle, _ count: Int) throws -> Data {
    var all = Data()
    while all.count < count, let more = try from.read(upToCount: count - all.count), !more.isEmpty { all += more }
    return all
  }

  /// A piece at a time, whatever size whoever gives it says that it has. Returns the one it had.
  func seal(_ name: String, _ from: FileHandle, to: FileHandle, most: Int64, room: Int64) throws -> Int64 {
    let key = own(name)
    var (size, number): (Int64, UInt64) = (0, 0)
    var now = try Self.read(from, Self.block)
    while true {
      let next = now.count < Self.block ? Data() : try Self.read(from, Self.block)
      size += Int64(now.count)
      if size > most { throw TooLarge() }
      if size > room { throw NoRoom() }
      try autoreleasepool {
        let box = try AES.GCM.seal(now, using: key, nonce: Self.nonce(number), authenticating: Data([next.isEmpty ? 1 : 0]))
        try to.write(contentsOf: box.ciphertext + box.tag)
      }
      if next.isEmpty { return size }
      (now, number) = (next, number + 1)
    }
  }

  /// Throws for anything that is not what was sealed. What was written until then is not to be used.
  func open(_ name: String, _ from: FileHandle, to: FileHandle) throws -> Int64 {
    let key = own(name)
    var (size, number): (Int64, UInt64) = (0, 0)
    var now = try Self.read(from, Self.block + Self.tag)
    while true {
      let next = now.count < Self.block + Self.tag ? Data() : try Self.read(from, Self.block + Self.tag)
      try autoreleasepool {
        guard now.count >= Self.tag,
          let box = try? AES.GCM.SealedBox(nonce: Self.nonce(number), ciphertext: now.dropLast(Self.tag), tag: now.suffix(Self.tag)),
          let plain = try? AES.GCM.open(box, using: key, authenticating: Data([next.isEmpty ? 1 : 0]))
        else { throw Damaged() }
        try to.write(contentsOf: plain)
        size += Int64(plain.count)
      }
      if next.isEmpty { return size }
      (now, number) = (next, number + 1)
    }
  }

  /// Few words, whole in memory.
  func seal(_ name: String, _ few: Data) throws -> Data {
    guard let sealed = try AES.GCM.seal(few, using: own(name)).combined else { throw Damaged() }
    return sealed
  }

  func open(_ name: String, _ sealed: Data) throws -> Data { try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: own(name)) }
}
