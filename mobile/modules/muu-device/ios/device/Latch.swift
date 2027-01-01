import Foundation
import Security

/// A latch: whoever has its open half closes things, and only the phone's own half opens them again
/// (`LatchKey`). With this half alone, what somebody closed is as good as noise, also for who closed it.
public struct Latch {
  static let way = SecKeyAlgorithm.eciesEncryptionCofactorVariableIVX963SHA256AESGCM
  private let key: SecKey

  /// `half`: a point of P-256, as 65 bytes. Nil when it is not one.
  public init?(_ half: Data) {
    let about: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClass: kSecAttrKeyClassPublic, kSecAttrKeySizeInBits: 256]
    guard half.count == 65, let key = SecKeyCreateWithData(half as CFData, about as CFDictionary, nil) else { return nil }
    self.key = key
  }

  /// Nil when the system could not.
  public func close(_ few: Data) -> Data? { SecKeyCreateEncryptedData(key, Self.way, few as CFData, nil) as Data? }
}
