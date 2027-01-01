import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// The folder of an App Group where the share sheet leaves what was shared, until the app takes it in.
///
/// **The share sheet can put things in and cannot read them**, not even those that it put: each one is
/// closed with the open half of a latch, that is all it gets from the app, and only the app has the
/// other (docs/specs/L2-mobile-store.md §12.4). Nothing in it says what it has, nor from whom.
///
/// What takes them out is not in the program of the share sheet (writing/LetterboxKey.swift).
///
/// One is there whole or not at all: it is made under a name that nobody looks at, and that changes when
/// everything of it is on the disk.
struct Letterbox {
  struct Full: Error {}
  /// The app was not opened since it was installed.
  struct Closed: Error {}

  static let half = "half"
  static let about = "about"
  static let key = "key"
  /// A sheet that iOS closed in the middle leaves one of these.
  static let unfinished = ".making-"
  /// Without any, neither this nor the phone can go on.
  private static let leftFree: Int64 = 50 * 1024 * 1024

  let root: URL

  /// Nil in an app that Apple did not give the group to.
  static let here: Letterbox? = (Bundle.main.object(forInfoDictionaryKey: "MuuShareGroup") as? String)
    .flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
    .map { Letterbox(root: $0.appendingPathComponent("arriving", isDirectory: true)) }

  func folders() throws -> [String] {
    guard try PrivateFolder.exists(root) else { return [] }
    return try FileManager.default.contentsOfDirectory(atPath: root.path).filter { UUID(uuidString: $0) != nil }
  }

  var room: Int64 {
    let free = (try? root.resourceValues(forKeys: [.volumeAvailableCapacityKey]))?.volumeAvailableCapacity ?? 0
    return Int64(free) - Self.leftFree
  }

  /// One that is being made.
  struct Making {
    fileprivate let root: URL
    fileprivate let folder: URL
    fileprivate let latch: Latch
    fileprivate let parcel = Parcel()
    let id = UUID().uuidString.lowercased()

    /// The file number `at`. Returns the size that it had.
    func add(_ at: Int, _ from: FileHandle, most: Int64, room: Int64) throws -> Int64 {
      let file = folder.appendingPathComponent(String(at))
      do {
        let to = try Letterbox.make(file)
        defer { try? to.close() }
        let size = try parcel.seal(String(at), from, to: to, most: most, room: room)
        try to.synchronize()
        return size
      } catch {
        unlink(file.path)
        throw error
      }
    }

    /// From here on the app finds it.
    func end(_ arrival: Arrival) throws {
      guard let closed = latch.close(parcel.key) else { throw Closed() }
      try PrivateFolder.write(folder.appendingPathComponent(Letterbox.key), closed)
      try PrivateFolder.write(folder.appendingPathComponent(Letterbox.about), parcel.seal(Letterbox.about, JSONEncoder().encode(arrival)))
      try PrivateFolder.sync(folder)
      guard rename(folder.path, root.appendingPathComponent(id).path) == 0 else { throw DiskError() }
      try PrivateFolder.sync(root)
    }

    func leave() { try? FileManager.default.removeItem(at: folder) }
  }

  func begin() throws -> Making {
    guard let half = try? Data(contentsOf: root.appendingPathComponent(Self.half)), let latch = Latch(half) else { throw Closed() }
    if try folders().count >= Arrival.mostWaiting { throw Full() }
    let folder = root.appendingPathComponent(Self.unfinished + UUID().uuidString)
    try PrivateFolder.make(folder)
    return Making(root: root, folder: folder, latch: latch)
  }

  private static func make(_ file: URL) throws -> FileHandle {
    let made = Darwin.open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    guard made >= 0 else { throw DiskError() }
    return FileHandle(fileDescriptor: made, closeOnDealloc: true)
  }
}
