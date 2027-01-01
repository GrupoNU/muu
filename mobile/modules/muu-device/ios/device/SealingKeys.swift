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
/// The Enclave has no keys of this kind, so what the Keychain keeps is each one closed with a key of
/// the Enclave, one for each service (ECIES). A copy of the Keychain opens nothing without this phone.
///
/// One that cannot be opened is `KeyFailure.wrong`, and only when it is sure: its closing key is not
/// there any more, or is there and opens other things. An Enclave that does not work now says nothing
/// about a key, and is another failure, from which nobody decides anything.
///
/// The Keychain outlives the app: a new installation finds what the former one left.
public final class SealingKeys {
  private static let way = SecKeyAlgorithm.eciesEncryptionCofactorVariableIVX963SHA256AESGCM
  /// The way the item is written, before it. Not a key as it is, whatever its length.
  private static let version: UInt8 = 1
  /// Two closing keys with one tag would be one that is not found.
  private static let making = NSLock()

  private let service: String
  /// Of the Keychain. Nil is the app's own, that no extension can read.
  private let group: String?
  var closing: String { "muu.sealing." + service }

  /// `group`: an App Group, that is a group of the Keychain too. Whoever has it can read these, and only
  /// whoever it was given to has it. What is asked with a group is not looked for in any other.
  public init(_ service: String, group: String? = nil) {
    self.service = service
    self.group = group
  }

  private func query(_ name: String? = nil) -> [CFString: Any] {
    var query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrSynchronizable: false]
    if let group { query[kSecAttrAccessGroup] = group }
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

  /// Whether it is there, that is not whether it can be opened. Throws when the phone cannot say.
  public func has(_ name: String) throws -> Bool { try item(name) != nil }

  /// Never over one that is there.
  public func create(_ name: String) throws {
    let bytes = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
    let own = try Self.making.withLock { try EnclaveKeys.find(closing, group) ?? EnclaveKeys.make(closing, group) }
    // Seen to open before anything is sealed with it.
    guard let closed = Self.close(bytes, own), Self.unclose(closed, own) == bytes else { throw KeychainFailure(status: errSecNotAvailable) }
    let item = query(name).merging([
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData: Data([Self.version]) + closed,
    ]) { $1 }
    let status = SecItemAdd(item as CFDictionary, nil)
    guard status == errSecSuccess else { throw KeychainFailure(status: status) }
  }

  public func delete(_ name: String) throws {
    let status = SecItemDelete(query(name) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainFailure(status: status) }
  }

  public func deleteAll() throws {
    for name in try names() { try delete(name) }
    try EnclaveKeys.delete(closing, group)
  }

  /// As the Keychain has it. Nil is only "it is not there": a phone that nobody unlocked since it started throws.
  private func item(_ name: String) throws -> Data? {
    var found: CFTypeRef?
    let status = SecItemCopyMatching(query(name).merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = found as? Data else { throw KeychainFailure(status: status) }
    return data
  }

  private func key(_ name: String) throws -> SymmetricKey {
    guard let item = try item(name) else { throw KeyFailure.missing }
    // Both are closed until the same moment: with this one there, "it is not there" is what it says.
    guard item.first == Self.version, let own = try EnclaveKeys.find(closing, group) else { throw KeyFailure.wrong }
    if let bytes = Self.unclose(item.dropFirst(), own), bytes.count == 32 { return SymmetricKey(data: bytes) }
    // The Enclave does not say why. If it opens something else now, it was this one.
    let other = Data("other".utf8)
    guard let closed = Self.close(other, own), Self.unclose(closed, own) == other else { throw KeychainFailure(status: errSecNotAvailable) }
    throw KeyFailure.wrong
  }

  private static func close(_ bytes: Data, _ own: SecKey) -> Data? {
    guard let open = SecKeyCopyPublicKey(own) else { return nil }
    return SecKeyCreateEncryptedData(open, way, bytes as CFData, nil) as Data?
  }

  private static func unclose(_ closed: Data, _ own: SecKey) -> Data? {
    SecKeyCreateDecryptedData(own, way, Data(closed) as CFData, nil) as Data?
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
