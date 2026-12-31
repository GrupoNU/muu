import Foundation

/// The disk could not do it (`errno`).
public struct DiskError: Error {
  public let number: Int32
  public init(_ number: Int32 = errno) { self.number = number }
}

/// A folder of the app that goes in no backup, with files that are written whole.
public enum PrivateFolder {
  /// Closed until somebody unlocks the phone for the first time after it starts, and not for longer:
  /// a notification is shown with it locked. What is made inside takes that from its folder.
  public static func make(_ folder: URL) throws {
    try FileManager.default.createDirectory(
      at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    // Each time, and looked at: a folder that something brought back would not have it.
    var same = folder
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try same.setResourceValues(values)
    let seen = try URL(fileURLWithPath: folder.path).resourceValues(forKeys: [.isExcludedFromBackupKey])
    guard seen.isExcludedFromBackup == true else { throw DiskError(EIO) }
  }

  /// By asking for the thing itself: `fileExists` also says no when it could not ask.
  public static func exists(_ file: URL) throws -> Bool {
    var about = stat()
    if lstat(file.path, &about) == 0 { return true }
    guard errno == ENOENT || errno == ENOTDIR else { throw DiskError() }
    return false
  }

  /// The new one whole and on the disk, or the one there was. Its name is sure to stay after `sync` of its folder.
  public static func write(_ file: URL, _ bytes: Data) throws {
    let fresh = file.path + ".new"
    let open = Darwin.open(fresh, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600)
    guard open >= 0 else { throw DiskError() }
    defer { close(open) }
    try bytes.withUnsafeBytes { all in
      var done = 0
      while done < all.count {
        let count = Darwin.write(open, all.baseAddress! + done, all.count - done)
        if count < 0, errno == EINTR { continue }
        guard count > 0 else { throw DiskError() }
        done += count
      }
    }
    try toTheDisk(open)
    guard rename(fresh, file.path) == 0 else { throw DiskError() }
  }

  public static func sync(_ folder: URL) throws {
    let open = Darwin.open(folder.path, O_RDONLY)
    guard open >= 0 else { throw DiskError() }
    defer { close(open) }
    try toTheDisk(open)
  }

  /// `fsync` only takes it as far as the drive, that may lose it with the power.
  private static func toTheDisk(_ open: Int32) throws {
    if fcntl(open, F_FULLFSYNC) == 0 { return }
    guard fsync(open) == 0 else { throw DiskError() }
  }
}
