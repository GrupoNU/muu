import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// The disk could not do it, or could not say. Nothing is decided from it.
struct DiskFailure: Error {
  let reason: String
  init(_ reason: String) { self.reason = reason }
}

/// What the folders of the stores need of a disk. Each call that changes something is one step, so
/// that a test can stop the phone after any of them (Disk.kt).
///
/// A step that was done is seen at once and may be forgotten in a power cut. Only `sync` and what is
/// inside a file that `write` wrote are sure to stay.
protocol StoreDisk: AnyObject {
  func exists(_ path: String) throws -> Bool
  /// Names right inside. Throws when it cannot say: "I cannot read it" is not "it is empty".
  func list(_ path: String) throws -> [String]
  /// Nil when there is no such file. Throws when there is and it cannot be read.
  func read(_ path: String) throws -> Data?
  /// The new file whole, or the one there was. Its name is sure to stay after `sync` of its folder.
  func write(_ path: String, _ bytes: Data) throws
  func makeFolder(_ path: String) throws
  /// Whole or not at all, inside the same disk.
  func rename(_ from: String, _ to: String) throws
  /// A file or a folder with everything in it. Nothing there is not a failure.
  func delete(_ path: String) throws
  /// What was made, renamed or deleted right inside a folder stays after a power cut.
  func sync(_ folder: String) throws
}

/// The phone's own disk, from one folder down.
///
/// The folder is in no backup, and what is in it is closed until somebody unlocks the phone for the
/// first time after it starts: not for longer, or a notification could not be shown with it locked.
/// Whatever is made inside takes that from its folder.
final class PhoneDisk: StoreDisk {
  private let root: URL
  private var files: FileManager { .default }

  init(_ root: URL) { self.root = root }

  private func at(_ path: String) -> URL { path.isEmpty ? root : root.appendingPathComponent(path) }

  /// By asking for the thing itself: `fileExists` also says no when it could not ask.
  func exists(_ path: String) throws -> Bool {
    var about = stat()
    if lstat(at(path).path, &about) == 0 { return true }
    guard errno == ENOENT || errno == ENOTDIR else { throw failure("ask for it") }
    return false
  }

  func list(_ path: String) throws -> [String] {
    do { return try files.contentsOfDirectory(atPath: at(path).path) } catch { throw DiskFailure("The folder cannot be read") }
  }

  func read(_ path: String) throws -> Data? {
    guard try exists(path) else { return nil }
    do { return try Data(contentsOf: at(path)) } catch { throw DiskFailure("The file cannot be read") }
  }

  func write(_ path: String, _ bytes: Data) throws { try PrivateFolder.write(at(path), bytes) }

  func makeFolder(_ path: String) throws {
    if path.isEmpty { return try PrivateFolder.make(root) }
    if try exists(path) { return }
    try files.createDirectory(at: at(path), withIntermediateDirectories: true)
  }

  func rename(_ from: String, _ to: String) throws {
    // As one step: it never takes the place of something else.
    guard renamex_np(at(from).path, at(to).path, UInt32(RENAME_EXCL)) == 0 else { throw failure("move it") }
  }

  func delete(_ path: String) throws {
    remove(at(path).path)
    if try exists(path) { throw DiskFailure("It could not be deleted") }
  }

  /// It goes as far as it can. Of a link it deletes the link, and not what it points to.
  private func remove(_ path: String) {
    var about = stat()
    guard lstat(path, &about) == 0 else { return }
    guard about.st_mode & S_IFMT == S_IFDIR else {
      unlink(path)
      return
    }
    for name in (try? files.contentsOfDirectory(atPath: path)) ?? [] { remove(path + "/" + name) }
    rmdir(path)
  }

  func sync(_ folder: String) throws { try PrivateFolder.sync(at(folder)) }

  private func failure(_ what: String) -> DiskFailure { DiskFailure("The disk could not \(what) (\(errno))") }
}
