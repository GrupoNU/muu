import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

struct WritingFailure: Error {
  let code: String
  let reason: String
  init(_ reason: String, _ code: String = "ERR_WRITING") {
    self.reason = reason
    self.code = code
  }

  static let noFile = WritingFailure("There is no such file", "ERR_FILE")
  static let noApp = WritingFailure("Nothing on this phone does this", "ERR_NO_APP")
  static let tooLarge = WritingFailure("The file is too large", "ERR_TOO_LARGE")
  static let noRoom = WritingFailure("This phone has no room left for it", "ERR_NO_ROOM")
  static let busy = WritingFailure("Something else is being chosen", "ERR_BUSY")
}

/// What somebody is writing: one folder for each sign-in, that iOS does not empty by itself and no
/// backup takes. The rules of WritingFiles.kt.
///
/// Text is sealed with a key of its folder. Without that key, which goes with the folder, what a disk
/// may keep of an erased file says nothing. The files to attach are not sealed: they live there for
/// as long as they take to be sent, closed until the phone is unlocked for the first time.
struct WritingFiles {
  static let keys = "muu.writing"
  /// The same as in src/compose/photoPlace.ts.
  private static let mostHits = 4096
  private static let outgoing = "outgoing"

  private let root: URL
  private let mail: URL
  private let keys: SealingKeys
  private var disk: FileManager { .default }

  /// `mail` is where the accounts whose mail is kept have their folders (docs/specs/L2-mobile-store.md
  /// §4.1). Of those this reaches the files to attach, that go where the account's writing goes, and
  /// no other thing.
  init(root: URL, mail: URL, keys: SealingKeys) {
    self.root = root
    self.mail = mail
    self.keys = keys
  }

  /// The folder of an account and the rest of the path, when it is one of `outgoing`.
  private func account(_ path: String) -> (folder: String, rest: String)? {
    let names = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard names.first == "mail" else { return nil }
    let start = names.count > 1 && names[1] == ".aside" ? 2 : 1
    guard names.count > start + 2, names[start + 2] == Self.outgoing,
      Self.isPlain(names[start], most: 64, capitals: true, more: "_-"), Self.isPlain(names[start + 1], most: 80, capitals: false, more: "_=-")
    else { return nil }
    let rest = names[(start + 3)...].joined(separator: "/")
    return (names[1...(start + 1)].joined(separator: "/"), rest)
  }

  private static func isPlain(_ name: String, most: Int, capitals: Bool, more: String) -> Bool {
    (1...most).contains(name.utf8.count)
      && name.utf8.allSatisfy {
        (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || (capitals && (0x41...0x5A).contains($0)) || more.utf8.contains($0)
      }
  }

  /// A path that stays inside, whatever it is made of.
  func file(_ path: String) throws -> URL {
    do {
      guard let (folder, rest) = account(path) else { return try InsideFolder.at(path, in: root) }
      let own = rest.isEmpty ? "" : "/\(rest)"
      return try InsideFolder.at("\(folder)/\(Self.outgoing)\(own)", in: mail)
    } catch { throw WritingFailure("Outside of the folder") }
  }

  /// Makes the folder where a file goes. Never the one of an account: when it is not there it was
  /// erased, and a file that arrives late must not bring it back.
  func makeRoom(_ path: String) throws -> URL {
    let file = try file(path)
    let folder = file.deletingLastPathComponent()
    guard let (account, _) = account(path) else {
      try PrivateFolder.make(root)
      try disk.createDirectory(at: folder, withIntermediateDirectories: true)
      return file
    }
    let own = mail.appendingPathComponent(account)
    guard isFolder(own) else { throw WritingFailure("The account is not on this phone") }
    var missing: [URL] = []
    var at = folder
    while at.path.count > own.path.count {
      missing.append(at)
      at = at.deletingLastPathComponent()
    }
    for folder in missing.reversed() where mkdir(folder.path, 0o700) != 0 && errno != EEXIST {
      throw WritingFailure("The folder could not be made")
    }
    return file
  }

  private func isFolder(_ file: URL) -> Bool { type(file) == .typeDirectory }
  private func type(_ file: URL) -> FileAttributeType? { (try? disk.attributesOfItem(atPath: file.path))?[.type] as? FileAttributeType }

  /// One for each folder right inside, which is one for each sign-in.
  private func name(_ path: String) -> String { String(path.prefix { $0 != "/" }) }

  func seal(_ path: String, _ text: String) throws {
    // Text of an account with a folder of its own goes to its database.
    if account(path) != nil { throw WritingFailure("Only files go there") }
    let file = try makeRoom(path)
    if try !keys.has(name(path)) { try keys.create(name(path)) }
    try PrivateFolder.write(file, keys.seal(name(path), Data(text.utf8), path))
    try PrivateFolder.sync(file.deletingLastPathComponent())
  }

  func unseal(_ path: String) throws -> String? {
    let file = try file(path)
    guard type(file) != nil else { return nil }
    let sealed = try Data(contentsOf: file)
    do { return String(decoding: try keys.open(name(path), sealed, path), as: UTF8.self) } catch let failure as KeyFailure {
      throw WritingFailure(failure == .missing ? "The key is gone" : "The file is damaged")
    }
  }

  /// The names right inside a folder, without what a write that was cut leaves.
  func list(_ path: String) throws -> [String] {
    let folder = path.isEmpty ? root : try file(path)
    return ((try? disk.contentsOfDirectory(atPath: folder.path)) ?? []).filter { !$0.hasSuffix(".new") }
  }

  /// True when nothing is left of it, nor of its key when it is a whole folder of a sign-in.
  func erase(_ path: String) throws -> Bool {
    let file = try file(path)
    try? disk.removeItem(at: file)
    let isGone = type(file) == nil
    if path.contains("/") { return isGone }
    // The key even if a file resists: what stays cannot be read any more.
    try keys.delete(path)
    return try isGone && !keys.has(path)
  }

  func move(_ from: String, _ to: String) throws {
    let target = try makeRoom(to)
    guard rename(try file(from).path, target.path) == 0 else { throw WritingFailure("The file could not be put in its place") }
  }

  func size(_ path: String) throws -> Int64 {
    let file = try file(path)
    guard type(file) == .typeRegular else { return -1 }
    return try disk.attributesOfItem(atPath: file.path)[.size] as? Int64 ?? -1
  }

  /// Where these are in a file, as which one and where, one after the other and in order. Bytes go to
  /// and from JavaScript as text, one character for each.
  func search(_ path: String, _ texts: [String]) throws -> [Double] {
    let wanted = try texts.map { text -> [UInt8] in
      let bytes = try Self.bytes(text)
      if bytes.isEmpty { throw WritingFailure("Nothing to look for") }
      return bytes
    }
    // Most bytes start none of them.
    var starting = Array(repeating: [Int](), count: 256)
    for (which, text) in wanted.enumerated() { starting[Int(text[0])].append(which) }
    // Not in memory: a page at a time, by the system.
    let data = try Data(contentsOf: file(path), options: .alwaysMapped)
    var found: [Double] = []
    data.withUnsafeBytes { (all: UnsafeRawBufferPointer) in
      for at in 0..<all.count {
        let here = starting[Int(all[at])]
        if here.isEmpty { continue }
        for which in here where at + wanted[which].count <= all.count && wanted[which].indices.allSatisfy({ all[at + $0] == wanted[which][$0] }) {
          found += [Double(which), Double(at)]
          if found.count >= 2 * Self.mostHits { return }
        }
      }
    }
    return found
  }

  func read(_ path: String, _ at: Int, _ length: Int) throws -> String {
    let handle = try FileHandle(forReadingFrom: file(path))
    defer { try? handle.close() }
    guard at >= 0, length >= 0 else { throw WritingFailure("Outside of the file") }
    try handle.seek(toOffset: UInt64(at))
    let bytes = length == 0 ? Data() : try handle.read(upToCount: length) ?? Data()
    guard bytes.count == length, let text = String(data: bytes, encoding: .isoLatin1) else { throw WritingFailure("Outside of the file") }
    return text
  }

  /// Over what there is. A file never gets longer by this.
  func write(_ path: String, _ at: Int, _ text: String) throws {
    let bytes = try Self.bytes(text)
    let handle = try FileHandle(forUpdating: file(path))
    defer { try? handle.close() }
    guard at >= 0, UInt64(at + bytes.count) <= (try handle.seekToEnd()) else { throw WritingFailure("Outside of the file") }
    try handle.seek(toOffset: UInt64(at))
    try handle.write(contentsOf: bytes)
  }

  private static func bytes(_ text: String) throws -> [UInt8] {
    try text.unicodeScalars.map {
      guard let byte = UInt8(exactly: $0.value) else { throw WritingFailure("Not bytes") }
      return byte
    }
  }

  /// Copies what somebody chose, up to a size. Returns the one it has.
  func copyIn(_ source: URL, _ path: String, most: Double) throws -> Int64 {
    let file = try makeRoom(path)
    let input = try FileHandle(forReadingFrom: source)
    defer { try? input.close() }
    let room = try file.deletingLastPathComponent().resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity ?? 0
    let made = open(file.path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600)
    guard made >= 0 else { throw WritingFailure("The file could not be made") }
    let output = FileHandle(fileDescriptor: made, closeOnDealloc: true)
    var written = 0
    do {
      // Whatever size it says that it has.
      while let piece = try input.read(upToCount: 256 * 1024), !piece.isEmpty {
        written += piece.count
        if Double(written) > most { throw WritingFailure.tooLarge }
        if written > room - Self.leftFree { throw WritingFailure.noRoom }
        try output.write(contentsOf: piece)
      }
      try output.close()
    } catch {
      try? output.close()
      unlink(file.path)
      throw error
    }
    return Int64(written)
  }

  /// A new one, with what `work` writes in it. When that fails there is none.
  func make<T>(_ path: String, _ work: (FileHandle) throws -> T) throws -> T {
    let file = try makeRoom(path)
    let made = open(file.path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600)
    guard made >= 0 else { throw WritingFailure("The file could not be made") }
    let output = FileHandle(fileDescriptor: made, closeOnDealloc: true)
    defer { try? output.close() }
    do {
      let result = try work(output)
      try output.synchronize()
      return result
    } catch {
      unlink(file.path)
      throw error
    }
  }

  /// Without any, neither it nor what is being written can go on.
  private static let leftFree = 50 * 1024 * 1024
}
