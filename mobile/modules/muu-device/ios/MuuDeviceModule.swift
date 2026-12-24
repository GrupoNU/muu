import CryptoKit
import ExpoModulesCore
import Foundation
import Security
import dnssd

/// Only names of ours are listed or touched.
private let prefix = "muu.device."

private final class KeyMissing: Exception {
  override var code: String { "ERR_KEY_MISSING" }
  override var reason: String { "There is no such key on this phone" }
}

private final class KeyFailure: GenericException<String> {
  override var code: String { "ERR_KEY" }
  override var reason: String { "The key could not be used: \(param)" }
}

private final class DnsFailure: GenericException<Int32> {
  override var code: String { "ERR_DNS" }
  override var reason: String { "The system could not ask (\(param))" }
}

/// What the app needs from the phone and no JavaScript can do: a key that never
/// leaves the Secure Enclave, hashes, randomness and SRV records.
///
/// Every binary value travels as base64url without padding.
public final class MuuDeviceModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MuuDevice")

    Function("sha256") { (text: String) in
      encode(Data(SHA256.hash(data: Data(text.utf8))))
    }

    Function("random") { (bytes: Int) throws -> String in
      var data = Data(count: bytes)
      let status = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, bytes, $0.baseAddress!) }
      guard status == errSecSuccess else { throw KeyFailure("random \(status)") }
      return encode(data)
    }

    AsyncFunction("createKey") { (name: String) throws -> [String: String] in
      try deleteKey(name)
      // The simulator has no Secure Enclave, and neither has a very old iPad.
      if SecureEnclave.isAvailable { try generate(name, enclave: true) } else { try generate(name, enclave: false) }
      guard let key = try describe(name) else { throw KeyMissing() }
      return key
    }

    AsyncFunction("readKey") { (name: String) throws -> [String: String]? in
      try describe(name)
    }

    AsyncFunction("sign") { (name: String, text: String) throws -> String in
      guard let key = try find(name) else { throw KeyMissing() }
      var error: Unmanaged<CFError>?
      guard
        let signature = SecKeyCreateSignature(
          key, .ecdsaSignatureMessageX962SHA256, Data(text.utf8) as CFData, &error)
      else { throw KeyFailure(describe(error)) }
      return encode(signature as Data)
    }

    AsyncFunction("deleteKey") { (name: String) throws in
      try deleteKey(name)
    }

    AsyncFunction("listKeys") { () -> [String] in
      let query: [CFString: Any] = [
        kSecClass: kSecClassKey,
        kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
        kSecReturnAttributes: true,
        kSecMatchLimit: kSecMatchLimitAll,
      ]
      var found: CFTypeRef?
      guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess,
        let items = found as? [[CFString: Any]]
      else { return [] }
      return items.compactMap { item in
        guard let tag = item[kSecAttrApplicationTag] as? Data,
          let name = String(data: tag, encoding: .utf8), name.hasPrefix(prefix)
        else { return nil }
        return String(name.dropFirst(prefix.count))
      }
    }

    // The data of each record.
    AsyncFunction("querySrv") { (name: String, promise: Promise) in
      SrvQuery.start(name) { result in
        switch result {
        case .success(let records): promise.resolve(records.map(encode))
        case .failure(let error): promise.reject(error)
        }
      }
    }
  }
}

private func encode(_ data: Data) -> String {
  data.base64EncodedString()
    .replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "=", with: "")
}

private func describe(_ error: Unmanaged<CFError>?) -> String {
  guard let error = error?.takeRetainedValue() else { return "unknown" }
  return "\(CFErrorGetDomain(error) as String) \(CFErrorGetCode(error))"
}

private func generate(_ name: String, enclave: Bool) throws {
  var error: Unmanaged<CFError>?
  // After the first unlock, so that a notification can be fetched with the
  // phone locked; never on another device, not even from a backup.
  guard
    let access = SecAccessControlCreateWithFlags(
      nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, enclave ? .privateKeyUsage : [], &error)
  else { throw KeyFailure(describe(error)) }
  var attributes: [CFString: Any] = [
    kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
    kSecAttrKeySizeInBits: 256,
    kSecPrivateKeyAttrs: [
      kSecAttrIsPermanent: true,
      kSecAttrApplicationTag: Data((prefix + name).utf8),
      kSecAttrAccessControl: access,
    ] as [CFString: Any],
  ]
  if enclave { attributes[kSecAttrTokenID] = kSecAttrTokenIDSecureEnclave }
  guard SecKeyCreateRandomKey(attributes as CFDictionary, &error) != nil else {
    throw KeyFailure(describe(error))
  }
}

private func query(_ name: String) -> [CFString: Any] {
  [
    kSecClass: kSecClassKey,
    kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
    kSecAttrApplicationTag: Data((prefix + name).utf8),
  ]
}

private func find(_ name: String) throws -> SecKey? {
  var item: CFTypeRef?
  let wanted = query(name).merging([kSecReturnRef: true]) { current, _ in current }
  let status = SecItemCopyMatching(wanted as CFDictionary, &item)
  if status == errSecItemNotFound { return nil }
  guard status == errSecSuccess, let item else { throw KeyFailure("read \(status)") }
  return (item as! SecKey)
}

private func deleteKey(_ name: String) throws {
  let status = SecItemDelete(query(name) as CFDictionary)
  guard status == errSecSuccess || status == errSecItemNotFound else { throw KeyFailure("delete \(status)") }
}

private func describe(_ name: String) throws -> [String: String]? {
  guard let key = try find(name) else { return nil }
  var error: Unmanaged<CFError>?
  // 0x04, then both coordinates at their full length (SEC 1 §2.3.3).
  guard let point = SecKeyCopyPublicKey(key).flatMap({ SecKeyCopyExternalRepresentation($0, &error) }) as Data?,
    point.count == 65
  else { throw KeyFailure(describe(error)) }
  let attributes = SecKeyCopyAttributes(key) as? [CFString: Any]
  let enclave = attributes?[kSecAttrTokenID] as? String == kSecAttrTokenIDSecureEnclave as String
  return [
    "x": encode(point.subdata(in: 1..<33)),
    "y": encode(point.subdata(in: 33..<65)),
    "storage": enclave ? "enclave" : "software",
  ]
}

/// One question to the system's resolver, answered once.
private final class SrvQuery {
  private static let queue = DispatchQueue(label: "muu.srv")
  private static let timeout = 6.0

  private var service: DNSServiceRef?
  private var records: [Data] = []
  private var done: ((Result<[Data], Exception>) -> Void)?

  static func start(_ name: String, done: @escaping (Result<[Data], Exception>) -> Void) {
    let query = SrvQuery()
    query.done = done
    queue.async { query.run(name) }
  }

  private func run(_ name: String) {
    // Held by the system until finish() lets go of it.
    let context = Unmanaged.passRetained(self).toOpaque()
    let status = DNSServiceQueryRecord(
      &service, kDNSServiceFlagsReturnIntermediates | kDNSServiceFlagsTimeout, 0, name,
      UInt16(kDNSServiceType_SRV), UInt16(kDNSServiceClass_IN),
      { _, flags, _, error, _, type, _, length, data, _, context in
        guard let context else { return }
        let query = Unmanaged<SrvQuery>.fromOpaque(context).takeUnretainedValue()
        if error == kDNSServiceErr_NoError, type == UInt16(kDNSServiceType_SRV), let data {
          query.records.append(Data(bytes: data, count: Int(length)))
        }
        if error != kDNSServiceErr_NoError && error != kDNSServiceErr_NoSuchRecord
          && error != kDNSServiceErr_NoSuchName {
          query.finish(.failure(DnsFailure(error)))
        } else if flags & kDNSServiceFlagsMoreComing == 0 && (type == UInt16(kDNSServiceType_SRV) || error != 0) {
          query.finish(.success(query.records))
        }
      }, context)
    guard status == kDNSServiceErr_NoError, let service else {
      finish(.failure(DnsFailure(status)))
      return
    }
    DNSServiceSetDispatchQueue(service, SrvQuery.queue)
    SrvQuery.queue.asyncAfter(deadline: .now() + SrvQuery.timeout) { [weak self] in
      self?.finish(.failure(DnsFailure(Int32(kDNSServiceErr_Timeout))))
    }
  }

  private func finish(_ result: Result<[Data], Exception>) {
    guard let done else { return }
    self.done = nil
    if let service { DNSServiceRefDeallocate(service) }
    service = nil
    done(result)
    Unmanaged.passUnretained(self).release()
  }
}
