import Foundation

/// Small files, one next to the other. Throws when it cannot say: "I cannot read it" is not "there is none".
protocol Shelf: AnyObject {
  func names() throws -> [String]
  func read(_ name: String) throws -> Data?
  /// The new one whole, or the one there was. On the disk when it returns.
  func write(_ name: String, _ bytes: Data) throws
  /// What is not there is not a failure.
  func delete(_ name: String) throws
}

/// Seals with a key that is only good on this phone, one for each name.
protocol Seal: AnyObject {
  func close(_ name: String, _ plain: Data) throws -> Data
  /// Nil: the key is not there, or it did not seal this.
  func open(_ name: String, _ sealed: Data) throws -> Data?
  func forget(_ name: String) throws
  func names() throws -> [String]
}

/// What the notices of an account need to know of it, as the app said it last.
struct AccountInfo: Equatable {
  let id: String
  let server: String
  let address: String
  let canWrite: Bool

  var fields: [String: Any] { ["id": id, "server": server, "address": address, "canWrite": canWrite] }

  static func read(_ value: Any) -> AccountInfo? {
    guard let fields = value as? [String: Any], let id = fields["id"] as? String else { return nil }
    return AccountInfo(
      id: id, server: fields["server"] as? String ?? "", address: fields["address"] as? String ?? "",
      canWrite: fields["canWrite"] as? Bool ?? false)
  }

  /// As JavaScript writes them.
  static func list(_ json: String) throws -> [AccountInfo] {
    guard let all = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [Any] else { throw NotAName() }
    return try all.map { one in
      guard let info = read(one) else { throw NotAName() }
      return info
    }
  }
}

struct NotAName: Error {}

/// What names a file or a key is never a way to another one.
func checked(_ id: String) throws -> String {
  guard (1...64).contains(id.utf8.count),
    id.utf8.allSatisfy({ (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2D || $0 == 0x5F })
  else { throw NotAName() }
  return id
}

/// What arrived already, so that nobody shows it again (docs/specs/L2-push.md §6.9, points 3 and 4).
struct Seen: Equatable {
  private static let kept = 64

  /// The highest first.
  var seqs: [Int64] = []
  var counted: [String: Int64] = [:]

  /// Also one from before all that are remembered: nobody can say that it is new.
  func has(_ seq: Int64) -> Bool { seqs.contains(seq) || (seqs.count >= Self.kept && seq < seqs.min()!) }

  func with(_ seq: Int64) -> Seen {
    has(seq) ? self : Seen(seqs: Array((seqs + [seq]).sorted(by: >).prefix(Self.kept)), counted: counted)
  }

  func isOld(_ picture: Picture) -> Bool { picture.at <= counted[picture.account] ?? .min }

  func with(_ picture: Picture) -> Seen { Seen(seqs: seqs, counted: counted.merging([picture.account: picture.at]) { $1 }) }
}

/// One subscription of a sign-in, with its keys and what was seen through it.
struct Subscription: Equatable {
  static let mostRepeats = 3
  static let day: Int64 = 86_400_000

  let id: String
  let signIn: String
  let keys: PushKeys
  var accounts: [AccountInfo]
  var seen = Seen()
  /// What the server sent to prove that this phone is there, for the app to give it back.
  var code: String?
  /// The app gave it back and the server took it: no other is waited for, and one that comes is one that
  /// somebody kept and sends again.
  var isProved = false
  /// The server closed the session, by what it says: the app has to ask.
  var isRevoked = false
  let madeAt: Int64
  /// How many arrived in a row that were not new.
  var repeats = 0
  /// Of each account, how many are not read, for the number on the icon: iOS has one for the whole app.
  var unread: [String: Int] = [:]

  /// The server seems to count again from an earlier number, as after it was restored: what it
  /// sends now cannot be told from what somebody kept and sends again. So nothing of it is shown,
  /// then or later, and the app makes another subscription (Subscriptions.kt says the rest).
  func isBehind(_ now: Int64) -> Bool { repeats >= Self.mostRepeats && !(0..<Self.day).contains(now - madeAt) }

  func account(_ id: String) -> AccountInfo? { accounts.first { $0.id == id } }

  func toBytes() throws -> Data {
    var fields: [String: Any] = [
      "signIn": signIn, "private": Base64Url.encode(keys.secret), "public": Base64Url.encode(keys.open), "auth": Base64Url.encode(keys.auth),
      "accounts": accounts.map(\.fields), "seqs": seen.seqs, "counted": seen.counted, "revoked": isRevoked, "madeAt": madeAt, "repeats": repeats,
      "unread": unread, "proved": isProved,
    ]
    if let code { fields["code"] = code }
    return try JSONSerialization.data(withJSONObject: fields)
  }

  static func read(_ id: String, _ bytes: Data) -> Subscription? {
    guard let fields = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any], let signIn = fields["signIn"] as? String,
      let accounts = fields["accounts"] as? [Any], let seqs = fields["seqs"] as? [NSNumber], let counted = fields["counted"] as? [String: NSNumber]
    else { return nil }
    func key(_ name: String) -> Data? { (fields[name] as? String).flatMap(Base64Url.decode) }
    guard let secret = key("private"), let open = key("public"), let auth = key("auth") else { return nil }
    return Subscription(
      id: id, signIn: signIn, keys: PushKeys(secret: secret, open: open, auth: auth), accounts: accounts.compactMap(AccountInfo.read),
      seen: Seen(seqs: seqs.map(\.int64Value), counted: counted.mapValues(\.int64Value)), code: fields["code"] as? String,
      isProved: fields["proved"] as? Bool ?? false, isRevoked: fields["revoked"] as? Bool ?? false, madeAt: (fields["madeAt"] as? NSNumber)?.int64Value ?? 0, repeats: fields["repeats"] as? Int ?? 0,
      unread: fields["unread"] as? [String: Int] ?? [:])
  }
}

/// The subscriptions of this phone, each in a file sealed with a key of its own. The private
/// half of each one is only here: no JavaScript sees it, and it is in no backup.
///
/// Two processes read and change them, the app and the extension of the notices. Whoever does holds
/// `Turn`, so none of this is asked by two at once.
final class Subscriptions {
  private let shelf: Shelf
  private let seal: Seal
  private let newId: () -> String
  private let clock: () -> Int64

  init(_ shelf: Shelf, _ seal: Seal, newId: @escaping () -> String = { UUID().uuidString.lowercased() }, clock: @escaping () -> Int64 = now) {
    self.shelf = shelf
    self.seal = seal
    self.newId = newId
    self.clock = clock
  }

  func all() throws -> [Subscription] { try shelf.names().compactMap(one) }

  func one(_ id: String) throws -> Subscription? {
    guard let sealed = try shelf.read(checked(id)) else { return nil }
    return try seal.open(id, sealed).flatMap { Subscription.read(id, $0) }
  }

  func create(_ signIn: String, _ accounts: [AccountInfo]) throws -> Subscription {
    let made = Subscription(id: newId(), signIn: signIn, keys: WebPush.makeKeys(), accounts: accounts, madeAt: clock())
    try put(made)
    return made
  }

  /// Changes the one there is now. One that was erased meanwhile does not come back.
  @discardableResult
  func change(_ id: String, _ change: (inout Subscription) -> Void) throws -> Subscription? {
    guard let before = try one(id) else { return nil }
    var after = before
    change(&after)
    if after != before { try put(after) }
    return after
  }

  /// The server took the proof.
  func prove(_ id: String) throws {
    try change(id) {
      $0.isProved = true
      $0.code = nil
    }
  }

  private func put(_ one: Subscription) throws { try shelf.write(checked(one.id), seal.close(one.id, one.toBytes())) }

  /// The key first: without it, what may be left of the file is of nobody. True when nothing is left.
  func erase(_ id: String) throws -> Bool {
    _ = try checked(id)
    // What counts is what is left, that is looked at.
    try? seal.forget(id)
    try? shelf.delete(id)
    guard let keys = try? seal.names(), let files = try? shelf.names() else { return false }
    return !keys.contains(id) && !files.contains(id)
  }

  /// Those of a sign-in. False when something is left, or nobody knows: one that does not open may be one of them.
  func eraseOf(_ signIn: String) -> Bool {
    guard let names = try? shelf.names() else { return false }
    return names.map { id -> Bool in
      let one = try? self.one(id)
      return one == nil || one?.signIn == signIn ? (try? erase(id)) == true : true
    }.allSatisfy { $0 }
  }

  /// Keys whose file is not there, as after being closed between the two.
  func tidy() throws {
    let files = Set(try shelf.names())
    for name in try seal.names() where !files.contains(name) { try seal.forget(name) }
  }

  /// What is not read in all the accounts. Of one that has two subscriptions, as while one takes the
  /// place of the other, the one that was told last.
  func unread() throws -> Int {
    var all: [String: (at: Int64, count: Int)] = [:]
    for one in try self.all() {
      for (account, count) in one.unread {
        let (key, at) = ("\(one.signIn)/\(account)", max(one.madeAt, (one.seen.counted[account] ?? 0) / 1000))
        if at >= all[key]?.at ?? .min { all[key] = (at, count) }
      }
    }
    return all.values.reduce(0) { $0 + $1.count }
  }
}

func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
