import CryptoKit
import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// What messages bring, sealed one by one (docs/specs/L2-mobile-store.md §5.5).
///
/// A file is a salt and blocks of `block` bytes, each with AES-256-GCM. Each file has a key of its
/// own, that comes from the account's and the salt, so the number of a block can be its nonce. A
/// block says its number, whether it is the last and what the file is: one that was cut, shuffled or
/// put in the place of another does not open.
///
/// It only adds at the end, and never makes the folder of an account: what was still arriving when
/// an order erased it brings nothing back. The same bytes as SealedFiles.kt.
struct SealedFiles {
  static let block = 64 * 1024
  private static let folder = "files"
  private static let salt = 32
  private static let tag = 16
  private static let version: UInt8 = 1

  let root: URL
  let random: (Int) -> Data

  /// The first block, number 0, makes the file. All of them have `block` bytes but the last.
  func add(_ account: String, _ name: String, _ key: Data, _ about: String, _ number: Int, _ bytes: Data, last: Bool) throws {
    guard number >= 0, bytes.count <= Self.block, last || bytes.count == Self.block else { throw DiskFailure("Not a block") }
    let file = try at(account, name)
    if number == 0 {
      let folder = file.deletingLastPathComponent().path
      // Only this one: the folder of the account is of whoever opened it.
      guard mkdir(folder, 0o700) == 0 || errno == EEXIST else { throw DiskFailure("The account is not here") }
      let made = open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
      guard made >= 0 else { throw DiskFailure("The file could not be made") }
      let handle = FileHandle(fileDescriptor: made, closeOnDealloc: true)
      try handle.write(contentsOf: random(Self.salt))
      try handle.close()
    }
    // It has to be there: one that was erased meanwhile is not to come back.
    let there = open(file.path, O_RDWR | O_NOFOLLOW)
    guard there >= 0 else { throw DiskFailure("The file is gone") }
    let handle = FileHandle(fileDescriptor: there, closeOnDealloc: true)
    defer { try? handle.close() }
    guard try handle.seekToEnd() == UInt64(place(number)) else { throw DiskFailure("Not the next block") }
    let box = try AES.GCM.seal(
      bytes, using: fileKey(handle, key), nonce: nonce(number), authenticating: said(about, last: last))
    try handle.seek(toOffset: UInt64(place(number)))
    try handle.write(contentsOf: box.ciphertext + box.tag)
    if last, fcntl(there, F_FULLFSYNC) != 0 { try handle.synchronize() }
  }

  /// How many blocks a file has. 0 when it is not here, or cannot be one of these.
  func blocks(_ account: String, _ name: String) throws -> Int {
    var about = stat()
    guard lstat(try at(account, name).path, &about) == 0, about.st_mode & S_IFMT == S_IFREG else { return 0 }
    let (rest, whole) = (Int(about.st_size) - Self.salt, Self.block + Self.tag)
    if rest <= 0 || (1..<Self.tag).contains(rest % whole) { return 0 }
    return (rest + whole - 1) / whole
  }

  /// Throws for anything that is not what was sealed.
  func read(_ account: String, _ name: String, _ key: Data, _ about: String, _ number: Int) throws -> Data {
    let count = try blocks(account, name)
    guard (0..<count).contains(number) else { throw DiskFailure("There is no such block") }
    let handle = try FileHandle(forReadingFrom: at(account, name))
    defer { try? handle.close() }
    let own = try fileKey(handle, key)
    try handle.seek(toOffset: UInt64(place(number)))
    guard let sealed = try handle.read(upToCount: Self.block + Self.tag), sealed.count >= Self.tag else {
      throw DiskFailure("There is no such block")
    }
    do {
      let box = try AES.GCM.SealedBox(nonce: nonce(number), ciphertext: sealed.dropLast(Self.tag), tag: sealed.suffix(Self.tag))
      return try AES.GCM.open(box, using: own, authenticating: said(about, last: number == count - 1))
    } catch { throw DiskFailure("The file is not what was kept") }
  }

  /// True when it is not here any more.
  func erase(_ account: String, _ name: String) throws -> Bool { unlink(try at(account, name).path) == 0 || errno == ENOENT || errno == ENOTDIR }

  func names(_ account: String) throws -> [String] {
    let folder = try folderOf(account)
    guard FileManager.default.fileExists(atPath: folder.path) else { return [] }
    do { return try FileManager.default.contentsOfDirectory(atPath: folder.path) } catch { throw DiskFailure("The folder cannot be read") }
  }

  private func place(_ number: Int) -> Int { Self.salt + number * (Self.block + Self.tag) }

  private func nonce(_ number: Int) throws -> AES.GCM.Nonce {
    guard let small = UInt32(exactly: number) else { throw DiskFailure("Not a block") }
    return try AES.GCM.Nonce(data: Data(count: 8) + withUnsafeBytes(of: small.bigEndian) { Data($0) })
  }

  private func said(_ about: String, last: Bool) -> Data { Data([Self.version, last ? 1 : 0]) + Data(about.utf8) }

  private func fileKey(_ handle: FileHandle, _ key: Data) throws -> SymmetricKey {
    guard key.count == StoreKeys.size else { throw DiskFailure("Not a key") }
    try handle.seek(toOffset: 0)
    guard let salt = try handle.read(upToCount: Self.salt), salt.count == Self.salt else { throw DiskFailure("The file is cut") }
    return SymmetricKey(data: Data(HMAC<SHA256>.authenticationCode(for: salt, using: SymmetricKey(data: key))))
  }

  private func at(_ account: String, _ name: String) throws -> URL {
    guard StoreFolders.isName(name) else { throw DiskFailure("Not a name") }
    return try folderOf(account).appendingPathComponent(name)
  }

  /// The folder of an account in a store, and nothing else: root/store/account/files. No link on the
  /// way: what erases takes the link, and not what it points to.
  private func folderOf(_ account: String) throws -> URL {
    let start = root.path + "/"
    let names = account.hasPrefix(start) ? account.dropFirst(start.count).split(separator: "/", omittingEmptySubsequences: false) : []
    guard names.count == 2, !names[0].hasPrefix("."),
      let folder = try? InsideFolder.at("\(names[0])/\(names[1])/\(Self.folder)", in: root)
    else { throw DiskFailure("Not the folder of an account") }
    return folder
  }
}
