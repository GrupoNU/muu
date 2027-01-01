import CryptoKit
import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// Everything of the notices that two processes of this phone share: the app, and the extension that
/// iOS runs when a notice arrives. They share this and nothing else (docs/specs/L2-push.md §6.11):
///
/// - a folder of an App Group of their own, with one sealed file for each subscription, and one in clear
///   that says what a button does and when somebody should look at the subscriptions;
/// - a sealed file with the key that marks what this app says (`Stamp`);
/// - the keys that seal those files, in the Keychain group of the same name.
///
/// No mail, no key of the mail, nor of a session.
struct PushPhone {
  static let keys = "muu.push"

  let subscriptions: Subscriptions
  let turn: Turn
  private let root: URL
  private let seal: PhoneSeal
  private let isApp: Bool

  init(_ root: URL, _ keys: SealingKeys, isApp: Bool) {
    self.root = root
    self.isApp = isApp
    seal = PhoneSeal(keys, canMake: isApp)
    subscriptions = Subscriptions(FileShelf(root.appendingPathComponent("subscriptions")), seal)
    turn = Turn(root.appendingPathComponent("turn"))
  }

  /// Nil in an app that was built without notices, or that Apple did not give the group to.
  static func here(isApp: Bool) -> PushPhone? {
    guard let group, let folder else { return nil }
    return PushPhone(folder, SealingKeys(keys, group: group), isApp: isApp)
  }

  /// As tools/withExtensions.js writes it, in the app and in the extension.
  static let group = Bundle.main.object(forInfoDictionaryKey: "MuuPushGroup") as? String
  static let folder = group.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }?
    .appendingPathComponent("push", isDirectory: true)

  struct Settings: Codable {
    var removal = "archive"
    /// In milliseconds. Nil: never.
    var renewAt: Int64?
  }

  /// Nothing of anybody: it is not sealed.
  var settings: Settings {
    (try? Data(contentsOf: root.appendingPathComponent("settings"))).flatMap { try? JSONDecoder().decode(Settings.self, from: $0) } ?? Settings()
  }

  func set(_ settings: Settings) throws {
    try PrivateFolder.make(root)
    try PrivateFolder.write(root.appendingPathComponent("settings"), JSONEncoder().encode(settings))
  }
}

extension PushPhone {
  fileprivate static let stamp = "stamp"

  /// Of the whole phone and not of a subscription: what is on the screen outlives the one it came through.
  /// The app makes it the first time. Call it with the turn of the phone.
  func stamp() -> Stamp {
    let shelf = FileShelf(root)
    do {
      if let sealed = try shelf.read(Self.stamp), let bytes = try seal.open(Self.stamp, sealed) { return Stamp(secret: SymmetricKey(data: bytes)) }
      // Not there, or of a key that is not. One that cannot be read now throws, and is not written over.
      guard isApp else { return Stamp(secret: nil) }
      let bytes = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
      try seal.forget(Self.stamp)
      try shelf.write(Self.stamp, seal.close(Self.stamp, bytes))
      return Stamp(secret: SymmetricKey(data: bytes))
    } catch { return Stamp(secret: nil) }
  }
}

/// Small files in one folder, whole and in no backup.
final class FileShelf: Shelf {
  private static let new = ".new"
  private let folder: URL

  init(_ folder: URL) { self.folder = folder }

  func names() throws -> [String] {
    guard try PrivateFolder.exists(folder) else { return [] }
    return try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { !$0.hasSuffix(Self.new) }
  }

  func read(_ name: String) throws -> Data? {
    let file = folder.appendingPathComponent(name)
    return try PrivateFolder.exists(file) ? Data(contentsOf: file) : nil
  }

  func write(_ name: String, _ bytes: Data) throws {
    try PrivateFolder.make(folder)
    try PrivateFolder.write(folder.appendingPathComponent(name), bytes)
    try PrivateFolder.sync(folder)
  }

  func delete(_ name: String) throws {
    unlink(folder.appendingPathComponent(name + Self.new).path)
    guard unlink(folder.appendingPathComponent(name).path) == 0 || errno == ENOENT || errno == ENOTDIR else { throw DiskError() }
    if try PrivateFolder.exists(folder) { try PrivateFolder.sync(folder) }
  }
}

/// With keys that need no unlocking but the first one: a notice arrives with the phone in a pocket.
final class PhoneSeal: Seal {
  private let keys: SealingKeys
  /// Only the app makes them: what the extension changes was made by it.
  private let canMake: Bool

  init(_ keys: SealingKeys, canMake: Bool) {
    self.keys = keys
    self.canMake = canMake
  }

  func close(_ name: String, _ plain: Data) throws -> Data {
    if canMake, try !keys.has(name) { try keys.create(name) }
    return try keys.seal(name, plain, name)
  }

  func open(_ name: String, _ sealed: Data) throws -> Data? {
    do { return try keys.open(name, sealed, name) } catch is KeyFailure { return nil }
  }

  func forget(_ name: String) throws { try keys.delete(name) }
  /// Those of the subscriptions, that whoever asks compares with their files.
  func names() throws -> [String] { try keys.names().filter { $0 != PushPhone.stamp } }
}

/// Whoever looks up an account and then puts something of it on the screen holds this, and so does
/// whoever takes one away: nothing is shown of one that just left. Here they are two processes, and it
/// is a file that holds it (`flock`), that the system lets go when the one that had it dies.
///
/// iOS closes an app that it suspends with a lock on a file of a group (`0xdead10cc`), so whoever has
/// it asks for the time to finish. It is held for an instant each time.
final class Turn {
  struct TooLong: Error {}

  private let file: URL
  private let inside = NSRecursiveLock()
  private var depth = 0
  private var open: Int32 = -1

  init(_ file: URL) { self.file = file }

  /// `wait`: how many seconds for the other one. It has less than 30 to say something.
  func take<T>(wait: TimeInterval = 8, _ work: () throws -> T) throws -> T {
    inside.lock()
    defer { inside.unlock() }
    if depth == 0 { try hold(wait) }
    depth += 1
    defer {
      depth -= 1
      if depth == 0 { letGo() }
    }
    return try work()
  }

  private var isOver: DispatchSemaphore?

  private func hold(_ wait: TimeInterval) throws {
    let over = DispatchSemaphore(value: 0)
    // Called again with true if the time ends, and then nobody waits for anything.
    ProcessInfo.processInfo.performExpiringActivity(withReason: "muu.push") { isExpired in if !isExpired { over.wait() } }
    do {
      try PrivateFolder.make(file.deletingLastPathComponent())
      let made = Darwin.open(file.path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
      guard made >= 0 else { throw DiskError() }
      let end = Date().addingTimeInterval(wait)
      while flock(made, LOCK_EX | LOCK_NB) != 0 {
        guard errno == EWOULDBLOCK || errno == EINTR, Date() < end else {
          close(made)
          throw TooLong()
        }
        usleep(20_000)
      }
      open = made
      isOver = over
    } catch {
      over.signal()
      throw error
    }
  }

  private func letGo() {
    flock(open, LOCK_UN)
    close(open)
    open = -1
    isOver?.signal()
    isOver = nil
  }
}
