import Foundation
import Security

/// Keys of P-256 made inside the Secure Enclave, by tag. They never leave it: it signs, or opens, and
/// gives the answer.
///
/// The simulator has nothing to keep one in, so there it is a common key. Every iPhone and iPad this
/// app runs on has an enclave: when it does not answer, there is no key, and not a weaker one.
enum EnclaveKeys {
  #if targetEnvironment(simulator)
    static let isThere = false
  #else
    static let isThere = true
  #endif

  /// It does not look whether there is one already.
  static func make(_ tag: String, _ group: String? = nil) throws -> SecKey {
    var error: Unmanaged<CFError>?
    // After the first unlock, so that a notification can be fetched with the
    // phone locked; never on another device, not even from a backup.
    guard
      let access = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, isThere ? .privateKeyUsage : [], &error)
    else { throw DeviceFailure.key(words(error)) }
    var own: [CFString: Any] = [kSecAttrIsPermanent: true, kSecAttrApplicationTag: Data(tag.utf8), kSecAttrAccessControl: access]
    if let group { own[kSecAttrAccessGroup] = group }
    var attributes: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits: 256, kSecPrivateKeyAttrs: own,
    ]
    if isThere { attributes[kSecAttrTokenID] = kSecAttrTokenIDSecureEnclave }
    guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else { throw DeviceFailure.key(words(error)) }
    return key
  }

  /// Nil when it is not there. A phone that was not unlocked since it started, or a Keychain
  /// that does not answer, is not that: it throws.
  static func find(_ tag: String, _ group: String? = nil) throws -> SecKey? {
    var item: CFTypeRef?
    let wanted = query(tag, group).merging([kSecReturnRef: true]) { current, _ in current }
    let status = SecItemCopyMatching(wanted as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let item, CFGetTypeID(item) == SecKeyGetTypeID() else {
      throw DeviceFailure.key("read \(status)")
    }
    return (item as! SecKey)
  }

  static func delete(_ tag: String, _ group: String? = nil) throws {
    let status = SecItemDelete(query(tag, group) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw DeviceFailure.key("delete \(status)") }
  }

  private static func query(_ tag: String, _ group: String?) -> [CFString: Any] {
    var query: [CFString: Any] = [kSecClass: kSecClassKey, kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrApplicationTag: Data(tag.utf8)]
    if let group { query[kSecAttrAccessGroup] = group }
    return query
  }

  static func words(_ error: Unmanaged<CFError>?) -> String {
    guard let error = error?.takeRetainedValue() else { return "unknown" }
    return "\(CFErrorGetDomain(error) as String) \(CFErrorGetCode(error))"
  }
}
