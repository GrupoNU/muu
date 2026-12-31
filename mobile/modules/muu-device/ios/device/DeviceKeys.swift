import Foundation
import Security

/// What went wrong, for JavaScript to tell one from another. Never says a key nor a name.
struct DeviceFailure: Error {
  let code: String
  let reason: String

  static let missing = DeviceFailure(code: "ERR_KEY_MISSING", reason: "There is no such key on this phone")

  static func key(_ detail: String) -> DeviceFailure {
    DeviceFailure(code: "ERR_KEY", reason: "The key could not be used: \(detail)")
  }

  static func dns(_ status: Int32) -> DeviceFailure {
    DeviceFailure(code: "ERR_DNS", reason: "The system could not ask (\(status))")
  }
}

/// One key of the Secure Enclave for each sign-in, that signs and never leaves.
enum DeviceKeys {
  /// Only names of ours are listed or touched.
  private static let prefix = "muu.device."
  private static let tokenId = kSecAttrTokenIDSecureEnclave as String

  struct Described {
    let x: Data
    let y: Data
    let storage: String
  }

  static func create(_ name: String) throws -> Described {
    try delete(name)
    _ = try EnclaveKeys.make(prefix + name)
    guard let key = try read(name) else { throw DeviceFailure.missing }
    return key
  }

  static func read(_ name: String) throws -> Described? {
    guard let key = try find(name) else { return nil }
    var error: Unmanaged<CFError>?
    // 0x04, then both coordinates at their full length (SEC 1 §2.3.3).
    guard let point = SecKeyCopyPublicKey(key).flatMap({ SecKeyCopyExternalRepresentation($0, &error) }) as Data?,
      point.count == 65
    else { throw DeviceFailure.key(EnclaveKeys.words(error)) }
    let attributes = SecKeyCopyAttributes(key) as? [CFString: Any]
    return Described(
      x: point.subdata(in: 1..<33),
      y: point.subdata(in: 33..<65),
      storage: attributes?[kSecAttrTokenID] as? String == tokenId ? "enclave" : "software")
  }

  /// ECDSA with SHA-256, in ASN.1.
  static func sign(_ name: String, _ text: Data) throws -> Data {
    guard let key = try find(name) else { throw DeviceFailure.missing }
    var error: Unmanaged<CFError>?
    guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, text as CFData, &error)
    else { throw DeviceFailure.key(EnclaveKeys.words(error)) }
    return signature as Data
  }

  static func delete(_ name: String) throws {
    try EnclaveKeys.delete(prefix + name)
  }

  /// Throws when it cannot say: "none" is an answer too.
  static func names() throws -> [String] {
    let query: [CFString: Any] = [
      kSecClass: kSecClassKey,
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecReturnAttributes: true,
      kSecMatchLimit: kSecMatchLimitAll,
    ]
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    if status == errSecItemNotFound { return [] }
    guard status == errSecSuccess, let items = found as? [[CFString: Any]] else {
      throw DeviceFailure.key("list \(status)")
    }
    return items.compactMap { item in
      guard let tag = item[kSecAttrApplicationTag] as? Data,
        let name = String(data: tag, encoding: .utf8), name.hasPrefix(prefix)
      else { return nil }
      return String(name.dropFirst(prefix.count))
    }
  }

  /// Nil when it is not there, and nothing else.
  static func find(_ name: String) throws -> SecKey? { try EnclaveKeys.find(prefix + name) }
}
