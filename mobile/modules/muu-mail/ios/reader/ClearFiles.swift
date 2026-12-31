import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// What a message brought, in clear: the reader draws from here, and what opens or takes a file
/// does it from here. So nothing stays without a reason (docs/specs/L2-mobile-store.md §5.4).
///
/// There is one reason to keep a file when everything else goes: **it was lent less than an
/// hour ago**, to the system's viewer or to the app somebody is sharing it to, that may still be
/// about to read it. Only an order to `erase` does not look at it: whoever leaves takes everything.
///
/// The same rules as ClearFiles.kt. Each part has a folder of its own, and the mark is in it.
struct ClearFiles {
  enum Failure: Error { case gone, notPlaced, notMarked }

  /// The person can come back to it for this long.
  static let lent: TimeInterval = 60 * 60
  private static let mark = ".lent"

  let folder: URL
  var now: () -> Date = Date.init
  private var files: FileManager { .default }

  init(_ folder: URL, now: @escaping () -> Date = Date.init) {
    self.folder = folder
    self.now = now
  }

  func at(_ path: String) throws -> URL { try InsideFolder.at(path, in: folder) }

  func write(_ path: String, _ bytes: Data, append: Bool) throws {
    let file = try at(path)
    if append {
      // Erased under a download that goes on: its next bytes must not bring it back.
      guard files.fileExists(atPath: file.path) else { throw Failure.gone }
      let handle = try FileHandle(forWritingTo: file)
      defer { try? handle.close() }
      try handle.seekToEnd()
      try handle.write(contentsOf: bytes)
      return
    }
    try makeFolder(of: file)
    // One begun with the phone open ends with it locked. Closed, it cannot be read until it is open again.
    try bytes.write(to: file, options: .completeFileProtectionUnlessOpen)
  }

  private func makeFolder(of file: URL) throws {
    try files.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
  }

  /// Its size, or -1. Somebody is going to use it, so its time begins again.
  func use(_ path: String) throws -> Int64 {
    let file = try at(path)
    guard let attributes = try? files.attributesOfItem(atPath: file.path),
      attributes[.type] as? FileAttributeType == .typeRegular, let size = attributes[.size] as? Int64
    else { return -1 }
    try? touch(file)
    return size
  }

  private func touch(_ file: URL) throws {
    try files.setAttributes([.modificationDate: now()], ofItemAtPath: file.path)
  }

  func move(_ from: String, _ to: String) throws {
    let (source, target) = (try at(from), try at(to))
    try makeFolder(of: target)
    // As one step, over whatever there is.
    guard rename(source.path, target.path) == 0 else { throw Failure.notPlaced }
  }

  /// Before anybody else hears of it. If this cannot be written, it is not lent.
  func lend(_ path: String) throws -> URL {
    let file = try at(path)
    let mark = file.deletingLastPathComponent().appendingPathComponent(Self.mark)
    guard files.createFile(atPath: mark.path, contents: Data()) else { throw Failure.notMarked }
    try touch(mark)
    return file
  }

  /// A date that is still to come is of a clock that was wrong, and is no reason.
  private func isLent(_ folder: URL) -> Bool {
    guard let since = modified(folder.appendingPathComponent(Self.mark)) else { return false }
    let age = now().timeIntervalSince(since)
    return age >= 0 && age < Self.lent
  }

  private func modified(_ file: URL) -> Date? {
    try? files.attributesOfItem(atPath: file.path)[.modificationDate] as? Date
  }

  /// Nobody is drawing it any more.
  func release(_ path: String) throws {
    let file = try at(path)
    let part = file.deletingLastPathComponent()
    if isLent(part) { return }
    try? files.removeItem(at: file)
    try? files.removeItem(at: part.appendingPathComponent(Self.mark))
    // Only when there is nothing else in it.
    if part.standardizedFileURL != folder.standardizedFileURL { rmdir(part.path) }
  }

  /// True when nothing is left of it.
  func erase(_ path: String) throws -> Bool {
    let file = try at(path)
    try? files.removeItem(at: file)
    return !files.fileExists(atPath: file.path)
  }

  func names() -> [String] { (try? files.contentsOfDirectory(atPath: folder.path)) ?? [] }

  /// Everything not touched since then, but what is lent. With 0, everything but that.
  func clean(olderThan age: TimeInterval) {
    clean(folder, age <= 0 ? .distantFuture : now().addingTimeInterval(-age))
  }

  private func clean(_ inside: URL, _ limit: Date) {
    if isLent(inside) { return }
    for name in (try? files.contentsOfDirectory(atPath: inside.path)) ?? [] {
      let file = inside.appendingPathComponent(name)
      // Of a link this is the link's: it goes, and not what it points to.
      guard let attributes = try? files.attributesOfItem(atPath: file.path) else { continue }
      // Its own date is of when something in it changed, that may be this very moment.
      let since = attributes[.modificationDate] as? Date ?? .distantPast
      if attributes[.type] as? FileAttributeType == .typeDirectory {
        clean(file, limit)
        if since <= limit { rmdir(file.path) }
      } else if since <= limit {
        try? files.removeItem(at: file)
      }
    }
  }
}
