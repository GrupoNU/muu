import CryptoKit
import Foundation

/// The phone stopped here. Once it did, no step does anything: what catches this and goes on, goes on alone.
struct Stopped: Error {}

struct FakeFailure: Error {
  let why: String
  init(_ why: String) { self.why = why }
}

/// How it stopped, and so what is found on starting again.
enum Cut: CaseIterable {
  /// The system closed the app: whatever was done is there.
  case killed
  /// The power went, and nothing that was not synchronized arrived.
  case power
  /// The power went, and some of it arrived, in any combination.
  case powerSome
}

/// The same numbers each time, for each seed.
struct Dice: RandomNumberGenerator {
  private var state: UInt64
  init(_ seed: Int) { state = UInt64(seed) &* 0x9E37_79B9_7F4A_7C15 &+ 1 }
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }
}

/// A disk where the name of a file is one thing and its content another, as in a real one: what is
/// done to names waits for `sync` of the folder (FakePhone.kt).
///
/// It takes one thing for granted, that APFS promises: a rename from one folder to another arrives
/// whole or does not arrive. After a power cut what was renamed is in one of both places.
final class FakeDisk: StoreDisk {
  class Node {}
  final class Bytes: Node {
    let value: Data
    init(_ value: Data) { self.value = value }
  }
  final class Folder: Node {
    var now: [String: Node] = [:]
    var kept: [String: Node] = [:]
  }
  private struct Move {
    let from: Folder, old: String, to: Folder, new: String, node: Node
  }

  private var dice: Dice
  private var moves: [Move] = []
  private(set) var root = Folder()
  var steps = 0
  var stopAfter = Int.max
  /// Paths that cannot be read, or listed, right now.
  var unreadable: Set<String> = []
  /// Paths that cannot be deleted right now.
  var stuck: Set<String> = []
  /// The folder of all the others is not there.
  var bare = false

  init(_ dice: Dice) { self.dice = dice }

  private func parts(_ path: String) -> [String] { path.split(separator: "/").map(String.init) }

  private func find(_ path: String) -> Node? {
    var at: Node = root
    for part in parts(path) {
      guard let next = (at as? Folder)?.now[part] else { return nil }
      at = next
    }
    return at
  }

  private func parent(_ path: String) throws -> Folder {
    guard let folder = find(parts(path).dropLast().joined(separator: "/")) as? Folder else { throw FakeFailure("no folder for \(path)") }
    return folder
  }

  func step(_ work: () throws -> Void) throws {
    if steps >= stopAfter { throw Stopped() }
    try work()
    steps += 1
    if steps >= stopAfter { throw Stopped() }
  }

  func exists(_ path: String) -> Bool { !bare && find(path) != nil }

  func list(_ path: String) throws -> [String] {
    guard !unreadable.contains(path), let folder = find(path) as? Folder else { throw FakeFailure("cannot list \(path)") }
    return folder.now.keys.sorted()
  }

  func read(_ path: String) throws -> Data? {
    if unreadable.contains(path) { throw FakeFailure("cannot read \(path)") }
    return (find(path) as? Bytes)?.value
  }

  func write(_ path: String, _ bytes: Data) throws { try step { try parent(path).now[parts(path).last!] = Bytes(bytes) } }

  func makeFolder(_ path: String) throws {
    if path.isEmpty { bare = false }
    if !exists(path) { try step { try parent(path).now[parts(path).last!] = Folder() } }
  }

  func rename(_ from: String, _ to: String) throws {
    try step {
      guard !exists(to), let node = find(from) else { throw FakeFailure("\(from) to \(to)") }
      let move = Move(from: try parent(from), old: parts(from).last!, to: try parent(to), new: parts(to).last!, node: node)
      move.from.now[move.old] = nil
      move.to.now[move.new] = node
      moves.append(move)
    }
  }

  /// From the inside out and one by one, as a real one: a cut leaves half of it.
  func delete(_ path: String) throws {
    guard let node = find(path) else { return }
    if stuck.contains(path) { throw FakeFailure("cannot delete \(path)") }
    if let folder = node as? Folder { for name in folder.now.keys.sorted() { try delete("\(path)/\(name)") } }
    try step { try parent(path).now[parts(path).last!] = nil }
  }

  func sync(_ folder: String) throws {
    try step {
      guard let synced = find(folder) as? Folder else { return }
      arrive { $0.from === synced || $0.to === synced }
      synced.kept = synced.now
    }
  }

  private func arrive(_ which: (Move) -> Bool) {
    for move in moves.filter(which) {
      move.from.kept[move.old] = nil
      move.to.kept[move.new] = move.node
    }
    moves.removeAll(where: which)
  }

  /// What a person did in the meantime, that is on the disk for good.
  func plant(_ path: String, _ text: String) {
    var at = root
    for part in parts(path).dropLast() {
      let next = at.now[part] as? Folder ?? Folder()
      at.now[part] = next
      at = next
    }
    at.now[parts(path).last!] = Bytes(Data(text.utf8))
    settle(root)
  }

  private func settle(_ folder: Folder) {
    for case let inside as Folder in folder.now.values { settle(inside) }
    folder.kept = folder.now
  }

  func restart(_ cut: Cut) {
    if cut == .powerSome {
      let some = moves.filter { _ in Bool.random(using: &dice) }
      arrive { move in some.contains { $0.node === move.node } }
    }
    if cut != .killed { lose(root, cut, moves) }
    moves = []
    settle(root)
    stopAfter = .max
  }

  private func lose(_ folder: Folder, _ cut: Cut, _ undone: [Move]) {
    var after: [String: Node] = [:]
    for name in Set(folder.kept.keys).union(folder.now.keys).sorted() {
      // One that did not arrive is where it was, and that is all.
      let moved = undone.contains { ($0.from === folder && $0.old == name) || ($0.to === folder && $0.new == name) }
      let arrived = !moved && cut == .powerSome && Bool.random(using: &dice)
      after[name] = arrived ? folder.now[name] : folder.kept[name]
    }
    folder.now = after
    for case let inside as Folder in after.values { lose(inside, cut, undone) }
  }

  func files(_ at: Folder? = nil, _ path: String = "") -> [String: String] {
    var all: [String: String] = [:]
    for (name, node) in (at ?? root).now {
      if let bytes = node as? Bytes { all[path + name] = String(decoding: bytes.value, as: UTF8.self) }
      if let folder = node as? Folder { all.merge(files(folder, "\(path)\(name)/")) { $1 } }
    }
    return all
  }
}

/// Keys that are there from the moment they are made, and gone from the moment they are deleted.
final class FakeHardware: StoreHardware {
  private let disk: FakeDisk
  var keys: [String: Int] = [:]
  private var made = 0
  /// What the Keychain does now, by the number of times it was looked at again.
  var trouble: (Int) -> Error? = { _ in nil }
  var looks = 0
  /// It does not say what it has right now.
  var silent = false

  init(_ disk: FakeDisk) { self.disk = disk }

  func names() -> [String] { Array(keys.keys) }
  func has(_ name: String) throws -> Bool {
    if silent { throw FakeFailure("the Keychain is busy") }
    return keys[name] != nil
  }
  func create(_ name: String) throws {
    try disk.step {
      made += 1
      keys[name] = made
    }
  }
  func delete(_ name: String) throws { try disk.step { keys[name] = nil } }

  private func head(_ name: String, _ about: String) throws -> Data {
    guard let key = keys[name] else { throw KeyFailure.missing }
    return Data("\(key)|\(about)|".utf8)
  }
  func seal(_ name: String, _ plain: Data, _ about: String) throws -> Data { try head(name, about) + plain }
  func open(_ name: String, _ sealed: Data, _ about: String) throws -> Data {
    if let error = trouble(looks) { throw error }
    let head = try head(name, about)
    guard sealed.starts(with: head) else { throw KeyFailure.wrong }
    return Data(sealed.dropFirst(head.count))
  }
  func again() { looks += 1 }
}

final class FakePhone {
  private var dice: Dice
  let disk: FakeDisk
  let hardware: FakeHardware
  var now: Int64 = 1000
  private(set) var folders: StoreFolders!

  init(_ seed: Int = 1) {
    dice = Dice(seed)
    disk = FakeDisk(Dice(seed + 1000))
    hardware = FakeHardware(disk)
    folders = StoreFolders(
      disk, hardware,
      random: { [unowned self] count in
        var bytes = Data(capacity: count)
        for _ in 0..<count { bytes.append(UInt8.random(in: 0...255, using: &self.dice)) }
        return bytes
      }, now: { [unowned self] in self.now })
  }

  func restart(_ cut: Cut) {
    disk.restart(cut)
    hardware.looks = 0
  }

  /// Where the writing of this text is, wherever it was moved. Nil when it is nowhere.
  func writing(_ text: String) -> String? { disk.files().first { $0.value == text }?.key }

  func keysOf(_ store: String) throws -> StoreKeys {
    guard let keys = try folders.open(store).keys else { throw FakeFailure("\(store) does not open") }
    return keys
  }
}
