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

/// One P-256 key for each sign-in, made inside the Secure Enclave, that signs and never leaves.
///
/// The simulator has nothing to keep one in, so there it is a common key, and says so. Every
/// iPhone and iPad this app runs on has an enclave: when it does not answer, there is no key,
/// and not a weaker one.
enum DeviceKeys {
  /// Only names of ours are listed or touched.
  private static let prefix = "muu.device."
  private static let tokenId = kSecAttrTokenIDSecureEnclave as String

  #if targetEnvironment(simulator)
    static let hasEnclave = false
  #else
    static let hasEnclave = true
  #endif

  struct Described {
    let x: Data
    let y: Data
    let storage: String
  }

  static func create(_ name: String) throws -> Described {
    try delete(name)
    var error: Unmanaged<CFError>?
    // After the first unlock, so that a notification can be fetched with the
    // phone locked; never on another device, not even from a backup.
    guard
      let access = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, hasEnclave ? .privateKeyUsage : [], &error)
    else { throw DeviceFailure.key(words(error)) }
    var attributes: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits: 256,
      kSecPrivateKeyAttrs: [
        kSecAttrIsPermanent: true,
        kSecAttrApplicationTag: Data((prefix + name).utf8),
        kSecAttrAccessControl: access,
      ] as [CFString: Any],
    ]
    if hasEnclave { attributes[kSecAttrTokenID] = kSecAttrTokenIDSecureEnclave }
    guard SecKeyCreateRandomKey(attributes as CFDictionary, &error) != nil else {
      throw DeviceFailure.key(words(error))
    }
    guard let key = try read(name) else { throw DeviceFailure.missing }
    return key
  }

  static func read(_ name: String) throws -> Described? {
    guard let key = try find(name) else { return nil }
    var error: Unmanaged<CFError>?
    // 0x04, then both coordinates at their full length (SEC 1 §2.3.3).
    guard let point = SecKeyCopyPublicKey(key).flatMap({ SecKeyCopyExternalRepresentation($0, &error) }) as Data?,
      point.count == 65
    else { throw DeviceFailure.key(words(error)) }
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
    else { throw DeviceFailure.key(words(error)) }
    return signature as Data
  }

  static func delete(_ name: String) throws {
    let status = SecItemDelete(query(name) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw DeviceFailure.key("delete \(status)")
    }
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

  private static func query(_ name: String) -> [CFString: Any] {
    [
      kSecClass: kSecClassKey,
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrApplicationTag: Data((prefix + name).utf8),
    ]
  }

  /// Nil when it is not there. A phone that was not unlocked since it started, or a Keychain
  /// that does not answer, is not that: it throws.
  static func find(_ name: String) throws -> SecKey? {
    var item: CFTypeRef?
    let wanted = query(name).merging([kSecReturnRef: true]) { current, _ in current }
    let status = SecItemCopyMatching(wanted as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let item, CFGetTypeID(item) == SecKeyGetTypeID() else {
      throw DeviceFailure.key("read \(status)")
    }
    return (item as! SecKey)
  }

  private static func words(_ error: Unmanaged<CFError>?) -> String {
    guard let error = error?.takeRetainedValue() else { return "unknown" }
    return "\(CFErrorGetDomain(error) as String) \(CFErrorGetCode(error))"
  }
}
