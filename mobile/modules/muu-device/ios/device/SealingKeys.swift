import CryptoKit
import Foundation
import Security

/// There is no such key on this phone, or the key is there and did not seal this.
public enum KeyFailure: Error { case missing, wrong }

/// The Keychain could not do it, or could not say. Nothing is decided from it.
public struct KeychainFailure: Error {
  public let status: OSStatus
}

/// Keys of AES-256-GCM in the Keychain, by name: after the first unlock, on this phone only and in no
/// backup. They ask for no finger and no face: a notification needs them with the phone locked, and a
/// key tied to a finger is lost when another one is added.
///
/// The Keychain outlives the app: a new installation finds what the former one left.
public final class SealingKeys {
  private let service: String

  public init(_ service: String) { self.service = service }

  private func query(_ name: String? = nil) -> [CFString: Any] {
    var query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrSynchronizable: false]
    if let name { query[kSecAttrAccount] = name }
    return query
  }

  public func names() throws -> [String] {
    var found: CFTypeRef?
    let asked = query().merging([kSecReturnAttributes: true, kSecMatchLimit: kSecMatchLimitAll]) { $1 }
    let status = SecItemCopyMatching(asked as CFDictionary, &found)
    if status == errSecItemNotFound { return [] }
    guard status == errSecSuccess, let items = found as? [[CFString: Any]] else { throw KeychainFailure(status: status) }
    return items.compactMap { $0[kSecAttrAccount] as? String }
  }

  /// Throws when the phone cannot say.
  public func has(_ name: String) throws -> Bool { try find(name) != nil }

  /// Never over one that is there.
  public func create(_ name: String) throws {
    let key = SymmetricKey(size: .bits256)
    let item = query(name).merging([
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData: key.withUnsafeBytes { Data($0) },
    ]) { $1 }
    let status = SecItemAdd(item as CFDictionary, nil)
    guard status == errSecSuccess else { throw KeychainFailure(status: status) }
  }

  public func delete(_ name: String) throws {
    let status = SecItemDelete(query(name) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainFailure(status: status) }
  }

  public func deleteAll() throws { for name in try names() { try delete(name) } }

  /// Nil is only "it is not there". A phone that nobody unlocked since it started throws.
  private func find(_ name: String) throws -> SymmetricKey? {
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query(name).merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = found as? Data, data.count == 32 else { throw KeychainFailure(status: status) }
    return SymmetricKey(data: data)
  }

  private func key(_ name: String) throws -> SymmetricKey {
    guard let key = try find(name) else { throw KeyFailure.missing }
    return key
  }

  /// `about` is not in it, and has to be the same to open it.
  public func seal(_ name: String, _ plain: Data, _ about: String) throws -> Data {
    guard let sealed = try AES.GCM.seal(plain, using: key(name), authenticating: Data(about.utf8)).combined else {
      throw KeyFailure.wrong
    }
    return sealed
  }

  public func open(_ name: String, _ sealed: Data, _ about: String) throws -> Data {
    let key = try key(name)
    guard let box = try? AES.GCM.SealedBox(combined: sealed),
      let plain = try? AES.GCM.open(box, using: key, authenticating: Data(about.utf8))
    else { throw KeyFailure.wrong }
    return plain
  }
}
