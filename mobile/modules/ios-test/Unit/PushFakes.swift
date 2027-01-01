import CryptoKit
import Foundation
import UserNotifications

final class MemoryShelf: Shelf {
  var files: [String: Data] = [:]
  var isBroken = false
  var isFull = false

  private func disk<T>(_ work: () -> T) throws -> T {
    if isBroken { throw FakeFailure("The disk does not answer") }
    return work()
  }

  func names() throws -> [String] { try disk { files.keys.sorted() } }
  func read(_ name: String) throws -> Data? { try disk { files[name] } }
  func write(_ name: String, _ bytes: Data) throws {
    if isFull { throw FakeFailure("full") }
    try disk { files[name] = bytes }
  }
  func delete(_ name: String) throws { try disk { files[name] = nil } }
}

/// Marks what it closes with the key, as the Keychain's do, and hides nothing.
final class MemorySeal: Seal {
  var keys: [String: UInt8] = [:]
  private var made: UInt8 = 0
  /// Says that it did it, and did not.
  var isLying = false
  /// Nobody unlocked the phone since it started.
  var isClosed = false

  func close(_ name: String, _ plain: Data) throws -> Data {
    if keys[name] == nil {
      made += 1
      keys[name] = made
    }
    return Data([keys[name]!]) + plain
  }
  func open(_ name: String, _ sealed: Data) throws -> Data? {
    if isClosed { throw FakeFailure("locked") }
    return keys[name] == sealed.first ? Data(sealed.dropFirst()) : nil
  }
  func forget(_ name: String) throws { if !isLying { keys[name] = nil } }
  func names() throws -> [String] { Array(keys.keys) }
}

/// The sending half, written from the RFCs and not from the other one.
func sealFor(_ keys: PushKeys, _ plain: Data, size: Int = 2048, mark: UInt8 = 2, recordSize: UInt32 = 4096) throws -> Data {
  let mine = P256.KeyAgreement.PrivateKey()
  let sender = mine.publicKey.x963Representation
  let shared = try mine.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: keys.open)).withUnsafeBytes { Data($0) }
  func mac(_ key: Data, _ data: Data) -> Data { Data(HMAC<SHA256>.authenticationCode(for: data, using: SymmetricKey(data: key))) }
  let salt = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
  let secret = mac(mac(keys.auth, shared), Data("WebPush: info\0".utf8) + keys.open + sender + [1])
  let start = mac(salt, secret)
  let key = mac(start, Data("Content-Encoding: aes128gcm\0".utf8) + [1]).prefix(16)
  let nonce = mac(start, Data("Content-Encoding: nonce\0".utf8) + [1]).prefix(12)
  let padded = plain + [mark] + Data(count: max(0, size - 86 - 16 - 1 - plain.count))
  let box = try AES.GCM.seal(padded, using: SymmetricKey(data: key), nonce: AES.GCM.Nonce(data: nonce))
  return salt + withUnsafeBytes(of: recordSize.bigEndian) { Data($0) } + [65] + sender + box.ciphertext + box.tag
}

/// What the relay gives to Apple, under `muu`.
func payload(_ keys: PushKeys, _ json: [String: Any]) throws -> [String: Any] {
  ["v": 1, "m": Base64Url.encode(try sealFor(keys, JSONSerialization.data(withJSONObject: json)))]
}

func mailJson(_ account: String = "a1", seq: Int = 1, _ subjects: [String] = ["Presupuesto"], thread: String? = nil, omitted: Int = 0, from: String = "Ana Pérez", count: Int? = nil)
  -> [String: Any]
{
  var json: [String: Any] = [
    "@type": "EmailPush", "accountId": account, "state": "e:1", "muu:seq": seq, "muu:omitted": omitted,
    "emails": subjects.enumerated().map { n, subject -> [String: Any] in
      [
        "id": "M\(seq)-\(n)", "threadId": thread ?? "T\(n)", "mailboxIds": ["b1": true], "receivedAt": String(format: "2026-12-23T14:%02d:10Z", seq % 60),
        "from": [["name": from, "email": "ana@example.com"]], "subject": subject,
      ]
    },
  ]
  if let count { json["emailCount"] = ["@type": "EmailCount", "count": count] }
  return json
}

func countJson(_ account: String = "a1", _ updated: String, live: [String] = [], isCut: Bool = false) -> [String: Any] {
  ["@type": "EmailCount", "accountId": account, "count": live.count, "updated": updated, "muu:live": live, "muu:liveTruncated": isCut]
}

/// The screen of a phone, that gives back what was put in it.
final class FakeScreen: Screen {
  var all: [(id: String, content: UNNotificationContent)] = []
  var count: Int?
  /// The system does not take one more.
  var isStuck = false

  func shown() -> [Shown] { all.map { Shown(id: $0.id, info: $0.content.userInfo) } }
  func put(_ id: String, _ content: UNNotificationContent) throws {
    if isStuck { throw FakeFailure("The system does not answer") }
    take([id])
    all.append((id, content))
  }
  func take(_ ids: [String]) { all.removeAll { ids.contains($0.id) } }
  func number(_ count: Int) { self.count = count }

  /// What a person reads, the newest last.
  var words: [String] { all.map { [$0.content.title, $0.content.subtitle, $0.content.body].filter { !$0.isEmpty }.joined(separator: " / ") } }
}
