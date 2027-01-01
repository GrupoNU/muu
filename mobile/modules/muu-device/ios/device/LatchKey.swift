import Foundation
import Security

/// The half of a latch that opens, in the Secure Enclave and in the app's own part of the Keychain: no
/// extension has it.
public struct LatchKey {
  private let tag: String

  public init(_ name: String) { tag = "muu.latch." + name }

  /// The open half of the one there is, or of another that is made now.
  public func half() throws -> Data {
    let key = try EnclaveKeys.find(tag) ?? EnclaveKeys.make(tag)
    var error: Unmanaged<CFError>?
    guard let open = SecKeyCopyPublicKey(key), let bytes = SecKeyCopyExternalRepresentation(open, &error) as Data? else {
      throw DeviceFailure.key(EnclaveKeys.words(error))
    }
    return bytes
  }

  /// Nil: it was closed for another one, somebody touched it, or this phone cannot open anything now.
  public func open(_ closed: Data) throws -> Data? {
    guard let key = try EnclaveKeys.find(tag) else { return nil }
    return SecKeyCreateDecryptedData(key, Latch.way, closed as CFData, nil) as Data?
  }

  /// What was closed for it does not open any more.
  public func delete() throws { try EnclaveKeys.delete(tag) }
}
