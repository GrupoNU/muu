import CryptoKit
import Foundation

/// The keys of one subscription, that are of no other: the one that opens a notice says which
/// server and which sign-in it is of (docs/specs/L2-push.md §6.9).
struct PushKeys: Equatable {
  let secret: Data
  /// 65 bytes, as the server has it.
  let open: Data
  let auth: Data
}

/// The receiving half of Web Push: RFC 8291 over RFC 8188, with what the system brings.
enum WebPush {
  private static let salt = 16
  private static let point = 65
  /// Salt, size of a record, length of the key id, and the key.
  private static let header = salt + 4 + 1 + point
  private static let tag = 16
  /// What every service of notifications takes (RFC 8030 §7.2). Muu's are 2048, always.
  private static let most = 4096

  static func makeKeys() -> PushKeys {
    let pair = P256.KeyAgreement.PrivateKey()
    return PushKeys(
      secret: pair.rawRepresentation, open: pair.publicKey.x963Representation,
      auth: SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) })
  }

  /// What was sealed for these keys. Nil: it was not, or somebody touched it.
  static func open(_ body: Data, _ keys: PushKeys) -> Data? {
    let all = [UInt8](body)
    guard (header + tag + 1...most).contains(all.count), all[salt + 4] == UInt8(point) else { return nil }
    let record = all[salt..<salt + 4].reduce(0) { $0 << 8 | Int($1) }
    let (random, sender, sealed) = (Data(all[..<salt]), Data(all[salt + 5..<header]), Data(all[header...]))
    // One record and no more, as RFC 8291 §4 asks. A point that is not on the curve is no key.
    guard sealed.count <= record, let theirs = try? P256.KeyAgreement.PublicKey(x963Representation: sender), sender.first == 4,
      let ours = try? P256.KeyAgreement.PrivateKey(rawRepresentation: keys.secret),
      let shared = try? ours.sharedSecretFromKeyAgreement(with: theirs)
    else { return nil }
    let secret = shared.hkdfDerivedSymmetricKey(
      using: SHA256.self, salt: keys.auth, sharedInfo: Data("WebPush: info\0".utf8) + keys.open + sender, outputByteCount: 32)
    func derived(_ about: String, _ length: Int) -> SymmetricKey {
      HKDF<SHA256>.deriveKey(inputKeyMaterial: secret, salt: random, info: Data("Content-Encoding: \(about)\0".utf8), outputByteCount: length)
    }
    guard let nonce = try? AES.GCM.Nonce(data: derived("nonce", 12).withUnsafeBytes { Data($0) }),
      let box = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: sealed.dropLast(tag), tag: sealed.suffix(tag)),
      let plain = try? AES.GCM.open(box, using: derived("aes128gcm", 16))
    else { return nil }
    return unpadded(plain)
  }

  private static func unpadded(_ plain: Data) -> Data? {
    // 2 is the mark of the last record. With 1 there would be another one.
    guard let end = plain.lastIndex(where: { $0 != 0 }), plain[end] == 2 else { return nil }
    return Data(plain[..<end])
  }
}
