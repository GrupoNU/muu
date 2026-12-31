import CryptoKit
import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// What is found on opening a store.
enum OpenedFolder: Equatable {
  case open(StoreKeys)
  /// There is no folder of that name.
  case absent
  /// Its key is not there, or opens neither copy of `keys`. Two looks said so. It may still come back.
  case lost
  /// There is an order to erase it.
  case erasing

  var keys: StoreKeys? { if case .open(let keys) = self { return keys } else { return nil } }
}

/// Something set aside, by what can be known without opening anything.
struct AsideFolder {
  let name: String
  let reason: String
  let store: String
  let since: Int64
  let shown: Int64
  let days: Int64
  let lastDay: Int64
  let overdue: Int64
}

/// The folders an order reaches: stores, and what was set aside.
struct EraseTargets: Equatable {
  var stores: [String] = []
  var asides: [String] = []
}

/// When it is not `isWhole`, it could not be known yet what else it reaches.
struct EraseOrder {
  let id: String
  let reason: String
  let targets: EraseTargets
  let isWhole: Bool
}

/// The folders where the mail of each sign-in lives (docs/specs/L2-mobile-store.md §4.1, §5, §6).
///
/// One rule is above the others: **what somebody was writing is erased by an order and by nothing
/// else.** A key that is missing, a record that is missing or an account that is not listed set it
/// aside, by renaming its folder. So everything here that deletes is one of three: `carryOut`, that
/// does what an order says; `eraseCopy`, of what can be downloaded again; and what `holdsWriting`
/// looked at and found empty.
///
/// It is StoreFolders.kt, step by step and with the same tests: the order of the steps is what makes
/// a phone that stops at any of them lose nothing. A change in one is a change in both.
final class StoreFolders {
  private static let keys = "keys"
  private static let second = "keys.2"
  private static let whose = "whose"
  private static let about = "about"
  private static let aside = ".aside"
  private static let erase = ".erase"
  private static let outgoing = "outgoing"
  private static let filesFolder = "files"
  private static let salt = 16
  static let reserve = "reserve"
  /// Room for a draft and for what SQLite writes besides.
  static let reserveSize = 4 * 1024 * 1024

  private let disk: StoreDisk
  private let hardware: StoreHardware
  private let random: (Int) -> Data
  private let now: () -> Int64

  init(_ disk: StoreDisk, _ hardware: StoreHardware, random: @escaping (Int) -> Data, now: @escaping () -> Int64) {
    self.disk = disk
    self.hardware = hardware
    self.random = random
    self.now = now
  }

  // MARK: Stores

  /// The stores there are, without those set aside.
  func stores() throws -> [String] { try disk.exists("") ? disk.list("").filter { !$0.hasPrefix(".") } : [] }

  /// A new one, with its key. It is there for good, or it will be found without `keys` and empty.
  func create(_ name: String, _ server: String, _ address: String) throws {
    try check(name)
    if try disk.exists(name) || hardware.has(name) { throw DiskFailure("There is a store with that name") }
    try disk.makeFolder("")
    try disk.makeFolder(name)
    let salt = random(Self.salt)
    try disk.write("\(name)/\(Self.whose)", salt + Self.digest(salt, server, address))
    try hardware.create(name)
    try writeKeys(name, name, StoreKeys(server: server, address: address))
    try disk.sync("")
  }

  private func writeKeys(_ folder: String, _ key: String, _ keys: StoreKeys) throws {
    let plain = try keys.toBytes()
    // One after the other, and each one on the disk: there is always a good one.
    for file in [Self.keys, Self.second] {
      try disk.write("\(folder)/\(file)", hardware.seal(key, plain, key))
      try disk.sync(folder)
    }
  }

  /// Opens a store. Throws when nobody knows, as when the Keychain does not answer: then nothing has
  /// to be moved, and the next start tries again.
  func open(_ name: String) throws -> OpenedFolder {
    try check(name)
    if try isOrdered(name) { return .erasing }
    if try !disk.exists(name) { return .absent }
    return try openAt(name, name)
  }

  private func isOrdered(_ name: String) throws -> Bool { try orders().contains { $0.targets.stores.contains(name) } }

  private func openAt(_ folder: String, _ key: String) throws -> OpenedFolder {
    let first = try look(folder, key)
    if case .open = first { return first }
    // What it says once is not enough.
    hardware.again()
    return try look(folder, key)
  }

  private func look(_ folder: String, _ key: String) throws -> OpenedFolder {
    var unknown: Error?
    let found = [Self.keys, Self.second].map { file -> Data? in
      do { return try disk.read("\(folder)/\(file)").map { try hardware.open(key, $0, key) } } catch is KeyFailure { return nil } catch {
        unknown = error
        return nil
      }
    }
    guard let good = found[0] ?? found[1] else {
      if let unknown { throw unknown }
      return .lost
    }
    let keys = try StoreKeys.read(good)
    // The first one is always the newest. A second that is behind, or damaged, would lose an account
    // the day the first one fails.
    if unknown == nil, found[0] == nil || found[0] != found[1] { try writeKeys(folder, key, keys) }
    return .open(keys)
  }

  /// The keys of an account, made the first time. Throws when there is something of that account and
  /// no key for it: another one would never open it. And when the keys are of another address: after
  /// a restore, an id can name another mailbox.
  func account(_ name: String, _ id: String, _ address: String) throws -> AccountKeys {
    guard let keys = try open(name).keys else { throw DiskFailure("The store is not open") }
    if let there = keys.account(id) {
      guard there.address.lowercased() == address.lowercased() else { throw DiskFailure("That account was of another address") }
      return there
    }
    let folder = "\(name)/\(Self.folderOf(id))"
    if try holdsWriting(folder) { throw DiskFailure("There is writing without its key") }
    let size = StoreKeys.size
    let made = AccountKeys(id: id, address: address, mail: random(size), own: random(size), files: random(size))
    try disk.makeFolder(folder)
    try writeKeys(name, name, keys.with(made))
    return made
  }

  /// The downloaded mail of an account, which can be downloaded again. Nothing else.
  func eraseCopy(_ name: String, _ id: String) throws {
    try check(name)
    try eraseCopyIn("\(name)/\(Self.folderOf(id))")
  }

  func eraseCopies(_ name: String) throws {
    try check(name)
    for account in try accountsIn(name) { try eraseCopyIn("\(name)/\(account)") }
  }

  private func eraseCopyIn(_ folder: String) throws {
    guard try disk.exists(folder) else { return }
    for file in try disk.list(folder) where Self.isCopy(file) { try disk.delete("\(folder)/\(file)") }
  }

  private func accountsIn(_ folder: String) throws -> [String] {
    guard try disk.exists(folder) else { return [] }
    let ours = [Self.keys, Self.second, Self.whose, Self.about]
    return try disk.list(folder).filter { !ours.contains($0) && !$0.hasSuffix(".new") }
  }

  /// Whether there is anything of an account besides its copy. Whatever is not known to be a copy
  /// counts as writing.
  private func holdsWriting(_ folder: String) throws -> Bool {
    guard try disk.exists(folder) else { return false }
    return try disk.list(folder).contains { file in
      if Self.isCopy(file) { return false }
      return try !(file == Self.outgoing && disk.list("\(folder)/\(file)").isEmpty)
    }
  }

  // MARK: A full disk

  /// A file next to `own.db` that is there only to be deleted when there is no room for what somebody
  /// writes. It never makes the folder of an account. It has bytes, and not zeros, that some disks
  /// would not give a place to.
  func keepReserve(_ name: String, _ id: String) throws {
    try check(name)
    let folder = "\(name)/\(Self.folderOf(id))"
    guard try disk.exists(folder), try !disk.exists("\(folder)/\(Self.reserve)") else { return }
    do { try disk.write("\(folder)/\(Self.reserve)", random(Self.reserveSize)) } catch {
      // Half of one would take the last room there is, and give none back.
      try? disk.delete("\(folder)/\(Self.reserve).new")
      throw error
    }
  }

  /// Room for what somebody writes, with nothing that is theirs: first the files that messages
  /// brought, that can be downloaded again and whose deletion needs no room, of every store that is
  /// in use. With an account, its reserve too. It goes as far as it can. True when something went.
  func makeRoom(_ name: String?, _ id: String?) throws -> Bool {
    var isMore = false
    func give(_ path: String) {
      guard (try? disk.exists(path)) == true, (try? disk.delete(path)) != nil else { return }
      isMore = true
    }
    if let stores = try? stores() {
      for store in stores {
        for account in (try? accountsIn(store)) ?? [] { give("\(store)/\(account)/\(Self.filesFolder)") }
      }
    }
    if let name, let id {
      try check(name)
      give("\(name)/\(Self.folderOf(id))/\(Self.reserve)")
    }
    return isMore
  }

  /// Whether somebody wrote anything with an account, by what its folder has.
  func isWritten(_ name: String, _ id: String) throws -> Bool {
    try check(name)
    return try holdsWriting("\(name)/\(Self.folderOf(id))")
  }

  private func storeHoldsWriting(_ folder: String) throws -> Bool {
    try accountsIn(folder).contains { try holdsWriting("\(folder)/\($0)") }
  }

  // MARK: Setting aside

  /// Takes a store out of the way without erasing what somebody was writing. Its copy goes. The name
  /// it has now, or nil when there was nothing to keep.
  func setAside(_ name: String, _ reason: String) throws -> String? {
    try check(name)
    if try !disk.exists(name) || isOrdered(name) { return nil }
    try eraseCopies(name)
    if try !storeHoldsWriting(name) {
      // Nothing of anybody: a store that was never used, or that did not get to be one.
      try hardware.delete(name)
      try disk.delete(name)
      try disk.sync("")
      return nil
    }
    let aside = try newAside()
    try disk.write("\(name)/\(Self.about)", aboutOf(reason, name))
    try disk.sync(name)
    try disk.rename(name, "\(Self.aside)/\(aside)")
    try disk.sync(Self.aside)
    try disk.sync("")
    return aside
  }

  /// The same for one account of a store that goes on being used. If the account comes back it gets
  /// other keys: these go with what they open.
  func setAsideAccount(_ name: String, _ id: String, _ reason: String) throws -> String? {
    try check(name)
    if try isOrdered(name) { return nil }
    // Without them nothing is moved: what was written would go without what opens it.
    guard let keys = try open(name).keys else { throw DiskFailure("The store does not open") }
    let aside = try moveAside(name, id, reason, keys)
    if keys.account(id) != nil { try writeKeys(name, name, keys.without(id)) }
    return aside
  }

  private func moveAside(_ name: String, _ id: String, _ reason: String, _ keys: StoreKeys) throws -> String? {
    let folder = "\(name)/\(Self.folderOf(id))"
    guard try disk.exists(folder) else { return nil }
    try eraseCopyIn(folder)
    if try !holdsWriting(folder) {
      try disk.delete(folder)
      try disk.sync(name)
      return nil
    }
    let aside = try newAside()
    let target = "\(Self.aside)/\(aside)"
    try disk.makeFolder(target)
    // What opens it goes first, and opens nothing else. A folder with this alone is of nobody.
    if let whose = try disk.read("\(name)/\(Self.whose)") { try disk.write("\(target)/\(Self.whose)", whose) }
    try writeKeys(target, name, StoreKeys(server: keys.server, address: keys.address, accounts: [keys.account(id)].compactMap { $0 }))
    try disk.write("\(target)/\(Self.about)", aboutOf(reason, name))
    try disk.sync(target)
    try disk.sync(Self.aside)
    try disk.rename(folder, "\(target)/\(Self.folderOf(id))")
    try disk.sync(target)
    try disk.sync(name)
    return aside
  }

  private func newAside() throws -> String {
    try disk.makeFolder("")
    try disk.makeFolder(Self.aside)
    try disk.sync("")
    return Self.hex(random(8))
  }

  func asides() throws -> [AsideFolder] {
    try asideNames().compactMap { name in
      let folder = "\(Self.aside)/\(name)"
      if try !storeHoldsWriting(folder) {
        // It was cut before anything came in.
        try disk.delete(folder)
        return nil
      }
      let about = try about(name)
      func number(_ key: String) -> Int64 { Self.number(about, key) }
      return AsideFolder(
        name: name, reason: about["reason"] ?? "unknown", store: about["key"] ?? "", since: number("since"), shown: number("shown"),
        days: number("days"), lastDay: number("lastDay"), overdue: number("overdue"))
    }
  }

  private func asideNames() throws -> [String] { try disk.exists(Self.aside) ? disk.list(Self.aside) : [] }

  /// What the rules about its ending need to remember. The rules are in keeper.ts.
  func note(_ name: String, shown: Int64, days: Int64, lastDay: Int64, overdue: Int64) throws {
    try check(name)
    let more = ["shown": "\(shown)", "days": "\(days)", "lastDay": "\(lastDay)", "overdue": "\(overdue)"]
    try disk.write("\(Self.aside)/\(name)/\(Self.about)", text(try about(name).merging(more) { $1 }))
    try disk.sync("\(Self.aside)/\(name)")
  }

  /// The keys of something set aside. It is for whoever has a right to see it, which this does not check.
  func openAside(_ name: String) throws -> OpenedFolder {
    try check(name)
    if try orders().contains(where: { $0.targets.asides.contains(name) }) { return .erasing }
    if try !disk.exists("\(Self.aside)/\(name)") { return .absent }
    return try openAt("\(Self.aside)/\(name)", keyOf(name))
  }

  private func about(_ aside: String) throws -> [String: String] {
    Self.fields(try disk.read("\(Self.aside)/\(aside)/\(Self.about)")).reduce(into: [:]) { $0[$1.0] = $1.1 }
  }

  private func aboutOf(_ reason: String, _ key: String) -> Data {
    text(["reason": Self.letters(reason), "since": "\(now())", "key": key])
  }

  private func text(_ about: [String: String]) -> Data {
    Data(about.map { "\($0.key)=\($0.value)" }.sorted().joined(separator: "\n").utf8)
  }

  private static func fields(_ data: Data?) -> [(String, String)] {
    String(decoding: data ?? Data(), as: UTF8.self).split(separator: "\n").compactMap { line -> (String, String)? in
      let parts = line.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
      return parts.count == 2 ? (parts[0], parts[1]) : nil
    }
  }

  private static func letters(_ text: String) -> String { String(text.filter { $0.isASCII && $0.isLetter }) }

  private static func number(_ about: [String: String], _ key: String) -> Int64 { about[key].flatMap { Int64($0) } ?? 0 }

  /// The key that opens something set aside.
  private func keyOf(_ aside: String) throws -> String { try about(aside)["key"] ?? "" }

  // MARK: Orders to erase

  /// Whether a folder was of that address at that server, without opening it.
  private func isOf(_ folder: String, _ server: String, _ address: String) throws -> Bool {
    guard let whose = try disk.read("\(folder)/\(Self.whose)"), whose.count > Self.salt else { return false }
    return Data(whose.dropFirst(Self.salt)) == Self.digest(Data(whose.prefix(Self.salt)), server, address)
  }

  func asidesOf(_ server: String, _ address: String) throws -> [String] {
    try asideNames().filter { try isOf("\(Self.aside)/\($0)", server, address) }
  }

  /// What an order for a server and an address reaches: the store of its session, and everything
  /// else here of the same person, whatever its name. Never `others`, which are the stores of the
  /// other sign-ins of the phone.
  func targets(_ store: String?, _ server: String, _ address: String, _ others: [String]) throws -> EraseTargets {
    if let store { try check(store) }
    var stores = try stores().filter { try $0 == store || (!others.contains($0) && isOf($0, server, address)) }
    // One that is not there any more may have left its key.
    if let store, !stores.contains(store) { stores.append(store) }
    return EraseTargets(stores: stores, asides: try asidesOf(server, address))
  }

  /// Writes an order down, before anything is erased. After this it is carried out, whatever happens.
  /// With a server and an address it is one whose `targets` could not be looked for: the rest of what
  /// was set aside until now is found when the disk answers.
  func order(_ reason: String, _ targets: EraseTargets, server: String? = nil, address: String? = nil) throws -> String {
    try checkAll(targets)
    let id = Self.hex(random(8))
    try disk.makeFolder("")
    try disk.makeFolder(Self.erase)
    var lines = ["reason=\(Self.letters(reason))"] + targets.stores.map { "store=\($0)" } + targets.asides.map { "aside=\($0)" }
    if let server, let address {
      lines += ["made=\(now())", "server=\(Self.hex(Data(server.utf8)))", "address=\(Self.hex(Data(address.utf8)))"]
    }
    try disk.write("\(Self.erase)/\(id)", Data(lines.joined(separator: "\n").utf8))
    try disk.sync(Self.erase)
    try disk.sync("")
    return id
  }

  func orders() throws -> [EraseOrder] {
    guard try disk.exists(Self.erase) else { return [] }
    return try disk.list(Self.erase).filter { !$0.hasSuffix(".new") }.compactMap { id in
      guard let data = try disk.read("\(Self.erase)/\(id)") else { return nil }
      let fields = Self.fields(data)
      func all(_ kind: String) -> [String] { fields.filter { $0.0 == kind }.map(\.1) }
      func names(_ kind: String) -> [String] { all(kind).filter(Self.isName) }
      let rest = setAsideBefore(all("made").first.flatMap { Int64($0) }, all("server").first, all("address").first)
      var asides = names("aside")
      for name in rest ?? [] where !asides.contains(name) { asides.append(name) }
      return EraseOrder(
        id: id, reason: names("reason").first ?? "unknown", targets: EraseTargets(stores: names("store"), asides: asides), isWhole: rest != nil)
    }
  }

  /// What was set aside later is of somebody who signed in again. Nil when it cannot be known now.
  private func setAsideBefore(_ made: Int64?, _ server: String?, _ address: String?) -> [String]? {
    guard let made, let server, let address else { return [] }
    return try? asidesOf(Self.unhex(server), Self.unhex(address)).filter { Self.number(try about($0), "since") <= made }
  }

  /// Erases, keys first: from then on nothing can be read, wherever this is cut. It goes as far as it
  /// can. True when nothing is left.
  func carryOut(_ targets: EraseTargets) throws -> Bool {
    try checkAll(targets)
    // A key may still open something that this order does not reach. When that cannot be known, the
    // keys of what was set aside stay: without its files one opens nothing.
    let others: [String]
    if let asides = try? asideNames(), let stores = try? stores() {
      others = asides.filter { !targets.asides.contains($0) }.map(keyOfOrNone) + stores.filter { !targets.stores.contains($0) }
    } else {
      others = [""]
    }
    let asideKeys = others.contains("") ? [] : targets.asides.map(keyOfOrNone).filter { !$0.isEmpty }
    var keys: [String] = []
    for key in targets.stores + asideKeys where !keys.contains(key) && !others.contains(key) { keys.append(key) }
    for key in keys { try? hardware.delete(key) }
    for store in targets.stores { try? disk.delete(store) }
    for aside in targets.asides { try? disk.delete("\(Self.aside)/\(aside)") }
    if try disk.exists(Self.aside) { try? disk.sync(Self.aside) }
    if try disk.exists("") { try? disk.sync("") }
    return (try? isGone(targets, keys)) ?? false
  }

  /// Looks, and does not trust what was done.
  private func isGone(_ targets: EraseTargets, _ keys: [String]) throws -> Bool {
    if try targets.stores.contains(where: { try disk.exists($0) }) { return false }
    if try targets.asides.contains(where: { try disk.exists("\(Self.aside)/\($0)") }) { return false }
    return try !keys.contains { try hardware.has($0) }
  }

  private func keyOfOrNone(_ aside: String) -> String { (try? keyOf(aside)) ?? "" }

  /// What was ordered before and may not have ended. It runs when the process starts, before anything else.
  @discardableResult
  func carryOutAll() throws -> Bool {
    try orders().map { try carryOut($0.targets) && $0.isWhole }.allSatisfy { $0 }
  }

  /// The record of the sign-in is gone too: the order can go. False, and it stays, while something is left.
  func finish(_ id: String) throws -> Bool {
    try check(id)
    guard let order = try orders().first(where: { $0.id == id }) else { return true }
    guard try carryOut(order.targets), order.isWhole else { return false }
    try disk.delete("\(Self.erase)/\(id)")
    try disk.sync(Self.erase)
    return true
  }

  /// Keys that open nothing that is here. A power cut can leave one behind. None goes when it is not
  /// known which ones are needed: without the folder, or with something set aside that does not say
  /// what opens it.
  func forgetUnusedKeys() throws {
    guard try disk.exists("") else { return }
    let aside = try asideNames().map(keyOf)
    if aside.contains("") { return }
    let used = Set(try stores() + aside + orders().flatMap(\.targets.stores))
    for name in try hardware.names() where !used.contains(name) { try hardware.delete(name) }
  }

  // MARK: Names

  /// Every name before the first thing goes. This is what erases, and to a disk an empty name is the
  /// folder with everybody's.
  private func checkAll(_ targets: EraseTargets) throws { try (targets.stores + targets.asides).forEach(check) }

  private func check(_ name: String) throws { guard Self.isName(name) else { throw DiskFailure("Not a name") } }

  /// By its bytes: letters, digits, "_" and "-" of ASCII, up to 64.
  static func isName(_ name: String) -> Bool {
    (1...64).contains(name.utf8.count) && name.utf8.allSatisfy { isPlain($0) || (0x41...0x5A).contains($0) }
  }

  private static func isPlain(_ byte: UInt8) -> Bool {
    (0x61...0x7A).contains(byte) || (0x30...0x39).contains(byte) || byte == 0x2D || byte == 0x5F
  }

  /// What can go without anybody losing anything.
  private static func isCopy(_ file: String) -> Bool {
    file == filesFolder || file == reserve || file == "\(reserve).new" || file == "mail.db" || file.hasPrefix("mail.db-")
  }

  /// Where something set aside is, from the folder of all of them.
  static func asideAt(_ name: String) -> String { "\(aside)/\(name)" }

  /// The folder of an account. This disk does not tell "A" from "a", so whatever is not plain gets another name.
  static func folderOf(_ id: String) -> String {
    (1...64).contains(id.utf8.count) && id.utf8.allSatisfy(isPlain) ? id : "=" + hex(Data(SHA256.hash(data: Data(id.utf8))))
  }

  private static func digest(_ salt: Data, _ server: String, _ address: String) -> Data {
    Data(SHA256.hash(data: salt + Data("\(server.lowercased())\n\(address.lowercased())".utf8)))
  }

  static func hex(_ bytes: Data) -> String { bytes.map { String(format: "%02x", $0) }.joined() }

  private static func unhex(_ text: String) -> String { String(decoding: bytes(ofHex: text) ?? Data(), as: UTF8.self) }

  static func bytes(ofHex text: String) -> Data? {
    let digits = Array(text.utf8)
    guard digits.count % 2 == 0 else { return nil }
    var out = Data()
    for at in stride(from: 0, to: digits.count, by: 2) {
      guard let byte = UInt8(String(decoding: digits[at..<at + 2], as: UTF8.self), radix: 16) else { return nil }
      out.append(byte)
    }
    return out
  }
}
