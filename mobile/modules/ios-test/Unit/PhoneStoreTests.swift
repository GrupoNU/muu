import CryptoKit
import XCTest

/// The rules of the folders on Apple's own disk and Keychain, and the files that are sealed.
final class PhoneStoreTests: XCTestCase {
  private var root: URL!
  private let keys = SealingKeys("muu.store.tests")
  private var disk: PhoneDisk!
  private var folders: StoreFolders!
  private var sealed: SealedFiles!
  private var account = ""
  private let key = Data(0..<32)
  private let block = SealedFiles.block

  private static func random(_ count: Int) -> Data {
    var bytes = Data(count: count)
    _ = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }
    return bytes
  }

  override func setUpWithError() throws {
    try keys.deleteAll()
    root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent("mail")
    disk = PhoneDisk(root)
    folders = StoreFolders(disk, keys, random: Self.random) { 1000 }
    sealed = SealedFiles(root: root, random: Self.random)
    account = root.appendingPathComponent("store/ana").path
  }

  override func tearDown() { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }

  func testAStoreIsMadeOpenedSetAsideAndErasedForReal() throws {
    try folders.create("one", "https://mail.example.com", "ana@example.com")
    let made = try folders.account("one", "a1", "ana@example.com")
    let own = root.appendingPathComponent("one/a1/own.db")
    try Data("Dear Luis".utf8).write(to: own)
    // Another process: nothing in memory.
    let again = StoreFolders(PhoneDisk(root), SealingKeys("muu.store.tests"), random: Self.random) { 2000 }
    XCTAssertEqual(try again.open("one").keys?.account("a1"), made)
    let aside = try XCTUnwrap(again.setAside("one", "noRecord"))
    XCTAssertEqual(try again.openAside(aside).keys?.account("a1"), made)
    XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent(".aside/\(aside)/a1/own.db")), Data("Dear Luis".utf8))
    let id = try again.order("wipe", again.targets(nil, "https://mail.example.com", "ana@example.com", []))
    XCTAssertTrue(try again.finish(id))
    XCTAssertEqual(try keys.names(), [])
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path).sorted(), [".aside", ".erase"])
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent(".aside").path), [])
  }

  func testTheFolderIsInNoBackupAndTheKeyOnNoOtherPhone() throws {
    try folders.create("one", "https://mail.example.com", "ana@example.com")
    XCTAssertEqual(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword, kSecAttrService: "muu.store.tests", kSecReturnAttributes: true, kSecMatchLimit: kSecMatchLimitAll,
    ]
    var found: CFTypeRef?
    XCTAssertEqual(SecItemCopyMatching(query as CFDictionary, &found), errSecSuccess)
    for item in try XCTUnwrap(found as? [[CFString: Any]]) {
      XCTAssertEqual(item[kSecAttrAccessible] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
    }
    #if !targetEnvironment(simulator)
      let made = try FileManager.default.attributesOfItem(atPath: root.appendingPathComponent("one/keys").path)
      XCTAssertEqual(made[.protectionKey] as? FileProtectionType, .completeUntilFirstUserAuthentication)
    #endif
  }

  func testAKeyTellsMissingFromWrong() throws {
    XCTAssertThrowsError(try keys.open("one", Data(count: 40), "one")) { XCTAssertEqual($0 as? KeyFailure, .missing) }
    try keys.create("one")
    XCTAssertThrowsError(try keys.create("one"), "never over one that is there")
    let made = try keys.seal("one", Data("x".utf8), "one")
    XCTAssertEqual(try keys.open("one", made, "one"), Data("x".utf8))
    for bad in [Data(), Data(count: 40), made.dropLast()] {
      XCTAssertThrowsError(try keys.open("one", bad, "one")) { XCTAssertEqual($0 as? KeyFailure, .wrong) }
    }
    XCTAssertThrowsError(try keys.open("one", made, "two"))
    XCTAssertTrue(try keys.has("one"))
    try keys.delete("one")
    XCTAssertFalse(try keys.has("one"))
  }

  private func query(_ name: String) -> [CFString: Any] {
    [kSecClass: kSecClassGenericPassword, kSecAttrService: "muu.store.tests", kSecAttrAccount: name]
  }

  private func item(_ name: String) throws -> Data {
    var found: CFTypeRef?
    XCTAssertEqual(SecItemCopyMatching(query(name).merging([kSecReturnData: true]) { $1 } as CFDictionary, &found), errSecSuccess)
    return try XCTUnwrap(found as? Data)
  }

  /// What the Keychain has opens nothing without the key that never leaves the Enclave.
  func testTheKeychainHasTheKeyClosed() throws {
    try keys.create("one")
    try keys.create("two")
    let made = try keys.seal("one", Data("x".utf8), "one")
    let one = try item("one")
    // The version, a point of the curve, 32 bytes and their tag.
    XCTAssertEqual(one.count, 1 + 65 + 32 + 16)
    for at in 0...(one.count - 32) {
      let key = SymmetricKey(data: one.dropFirst(at).prefix(32))
      XCTAssertNil(try? AES.GCM.open(AES.GCM.SealedBox(combined: made), using: key, authenticating: Data("one".utf8)))
    }
    XCTAssertNotEqual(one, try item("two"))
    let own = try XCTUnwrap(EnclaveKeys.find(keys.closing))
    let about = try XCTUnwrap(SecKeyCopyAttributes(own) as? [CFString: Any])
    #if targetEnvironment(simulator)
      XCTAssertNil(about[kSecAttrTokenID])
    #else
      XCTAssertEqual(about[kSecAttrTokenID] as? String, kSecAttrTokenIDSecureEnclave as String)
      XCTAssertNil(SecKeyCopyExternalRepresentation(own, nil))
    #endif
  }

  func testAKeyThatDoesNotOpenIsSaidToBeWrongAndIsStillThere() throws {
    try keys.create("one")
    let made = try keys.seal("one", Data("x".utf8), "one")
    let good = try item("one")
    func put(_ data: Data) { XCTAssertEqual(SecItemUpdate(query("one") as CFDictionary, [kSecValueData: data] as CFDictionary), errSecSuccess) }
    // Changed, cut, of another version, and a key as it is, that nobody of ours writes.
    var changed = good
    changed[good.count - 1] &+= 1
    var newer = good
    newer[0] = 2
    let all: [Data] = [changed, Data(good.dropLast()), newer, Data(count: 32), Data()]
    for bad in all {
      put(bad)
      XCTAssertThrowsError(try keys.open("one", made, "one")) { XCTAssertEqual($0 as? KeyFailure, .wrong) }
      XCTAssertTrue(try keys.has("one"))
    }
    put(good)
    XCTAssertEqual(try keys.open("one", made, "one"), Data("x".utf8))
    // The one that closes it is gone, and another one takes its place.
    try EnclaveKeys.delete(keys.closing)
    XCTAssertThrowsError(try keys.open("one", made, "one")) { XCTAssertEqual($0 as? KeyFailure, .wrong) }
    try keys.create("two")
    XCTAssertEqual(try keys.open("two", keys.seal("two", Data("y".utf8), "two"), "two"), Data("y".utf8))
    XCTAssertThrowsError(try keys.open("one", made, "one")) { XCTAssertEqual($0 as? KeyFailure, .wrong) }
  }

  /// The copy of the mail goes, and is brought again. What somebody wrote is set aside, whole, and said.
  func testWithoutTheKeyOfTheEnclaveNoWritingIsLost() throws {
    try folders.create("one", "https://mail.example.com", "ana@example.com")
    _ = try folders.account("one", "a1", "ana@example.com")
    let own = Data("sealed with a key that nobody has".utf8)
    try own.write(to: root.appendingPathComponent("one/a1/own.db"))
    try Data("a copy".utf8).write(to: root.appendingPathComponent("one/a1/mail.db"))
    try EnclaveKeys.delete(keys.closing)
    XCTAssertEqual(try folders.open("one"), .lost)
    XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("one/a1/own.db")), own)
    let aside = try XCTUnwrap(folders.setAside("one", "keyLost"))
    XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent(".aside/\(aside)/a1/own.db")), own)
    XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent(".aside/\(aside)/a1/mail.db").path))
    XCTAssertEqual(try folders.asides().map(\.reason), ["keyLost"])
    // And the person goes on, with another store.
    try folders.create("two", "https://mail.example.com", "ana@example.com")
    XCTAssertNotNil(try folders.open("two").keys)
  }

  func testTheDiskDoesNotReplaceNorFollow() throws {
    try disk.makeFolder("")
    try disk.write("a", Data("1".utf8))
    try disk.write("b", Data("2".utf8))
    XCTAssertThrowsError(try disk.rename("a", "b"))
    XCTAssertEqual(try disk.read("b"), Data("2".utf8))
    XCTAssertNil(try disk.read("c"))
    XCTAssertThrowsError(try disk.list("c"))
    let outside = root.deletingLastPathComponent().appendingPathComponent("outside")
    try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
    try Data("Dear Luis".utf8).write(to: outside.appendingPathComponent("x"))
    try disk.makeFolder("f")
    try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("f/link"), withDestinationURL: outside)
    try disk.delete("f")
    XCTAssertFalse(try disk.exists("f"))
    XCTAssertTrue(FileManager.default.fileExists(atPath: outside.appendingPathComponent("x").path))
  }

  func testTheKeysAreWrittenAsOnAndroid() throws {
    let account = AccountKeys(id: "a", address: "é", mail: Data(count: 32), own: Data(repeating: 1, count: 32), files: Data(repeating: 2, count: 32))
    let keys = StoreKeys(server: "s", address: "b", accounts: [account])
    let bytes = try keys.toBytes()
    XCTAssertEqual(bytes.prefix(18), Data([1, 0, 1, 0x73, 0, 1, 0x62, 0, 0, 0, 1, 0, 1, 0x61, 0, 2, 0xC3, 0xA9]))
    XCTAssertEqual(bytes.count, 18 + 96)
    XCTAssertEqual(try StoreKeys.read(bytes), keys)
    for cut in [0, 1, 5, 17, 60, bytes.count - 1] { XCTAssertThrowsError(try StoreKeys.read(bytes.prefix(cut)), "\(cut)") }
  }

  // MARK: Sealed files

  private func folderOfAnAccount() throws { try FileManager.default.createDirectory(atPath: account, withIntermediateDirectories: true) }

  private func keep(_ name: String, _ bytes: Data) throws {
    let count = max(1, (bytes.count + block - 1) / block)
    for n in 0..<count { try sealed.add(account, name, key, "b1", n, Data(bytes.dropFirst(n * block).prefix(block)), last: n == count - 1) }
  }

  private func read(_ name: String, about: String = "b1", with key: Data? = nil) throws -> Data {
    let count = try sealed.blocks(account, name)
    if count == 0 { throw DiskFailure("none") }
    return try (0..<count).reduce(into: Data()) { $0.append(try sealed.read(account, name, key ?? self.key, about, $1)) }
  }

  private func onDisk(_ name: String) -> URL { URL(fileURLWithPath: account).appendingPathComponent("files/\(name)") }

  func testGivesBackWhatWasKeptOfAnySizeAndNothingOfItIsInClear() throws {
    try folderOfAnAccount()
    for size in [0, 1, 15, 16, 17, block - 1, block, block + 1, 2 * block, 2 * block + 5] {
      let bytes = Self.random(size)
      try keep("f\(size)", bytes)
      XCTAssertEqual(try read("f\(size)"), bytes)
    }
    let text = Data(String(repeating: "Dear Luis, ", count: 9000).utf8)
    try keep("t1", text)
    try keep("t2", text)
    let (one, other) = (try Data(contentsOf: onDisk("t1")), try Data(contentsOf: onDisk("t2")))
    XCTAssertNil(one.range(of: Data("Dear".utf8)))
    XCTAssertNotEqual(one.dropFirst(32).prefix(64), other.dropFirst(32).prefix(64))
  }

  func testDoesNotOpenCutShuffledChangedUnderAnotherNameOrWithAnotherKey() throws {
    try folderOfAnAccount()
    let whole = block + 16
    let changes: [(Data) -> Data] = [
      { $0.dropLast(whole) }, { $0.dropLast() },
      { $0.prefix(32) + $0[(32 + whole)..<(32 + 2 * whole)] + $0[32..<(32 + whole)] + $0.dropFirst(32 + 2 * whole) },
    ] + [0, 40, 32 + whole + 3].map { at in { var all = $0; all[at] &+= 1; return all } }
    for (n, change) in changes.enumerated() {
      try keep("f\(n)", Self.random(3 * block))
      try change(Data(contentsOf: onDisk("f\(n)"))).write(to: onDisk("f\(n)"))
      XCTAssertThrowsError(try read("f\(n)"), "\(n)")
    }
    try keep("g", Self.random(5))
    XCTAssertThrowsError(try read("g", about: "b2"))
    XCTAssertThrowsError(try read("g", with: Data(count: 32)))
    XCTAssertThrowsError(try sealed.read(account, "g", key, "b1", 1))
  }

  func testOnlyAddsAtTheEndAndWhatWasErasedDoesNotComeBack() throws {
    try folderOfAnAccount()
    let part = Data(count: block)
    try sealed.add(account, "f1", key, "b1", 0, part, last: false)
    XCTAssertThrowsError(try sealed.add(account, "f1", key, "b1", 0, part, last: false))
    XCTAssertThrowsError(try sealed.add(account, "f1", key, "b1", 2, part, last: false))
    try sealed.add(account, "f1", key, "b1", 1, part, last: false)
    XCTAssertThrowsError(try sealed.add(account, "f1", key, "b1", 1, part, last: false))
    XCTAssertThrowsError(try sealed.add(account, "f1", key, "b1", 2, Data(count: 5), last: false))
    XCTAssertThrowsError(try sealed.add(account, "f1", key, "b1", 2, Data(count: block + 1), last: true))
    XCTAssertThrowsError(try read("f1"), "without its last block, it is not whole")
    XCTAssertTrue(try sealed.erase(account, "f1"))
    XCTAssertTrue(try sealed.erase(account, "f1"))
    XCTAssertThrowsError(try sealed.add(account, "f1", key, "b1", 2, part, last: true))
    XCTAssertEqual(try sealed.names(account), [])
    try FileManager.default.removeItem(atPath: root.appendingPathComponent("store").path)
    XCTAssertThrowsError(try sealed.add(account, "f2", key, "b1", 0, part, last: true))
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
  }

  func testReachesTheFilesOfAnAccountAndNoOtherThing() throws {
    try folderOfAnAccount()
    try keep("f1", Data(count: 5))
    for name in ["", "..", "../own.db", "a/b", ".x", "f1\u{0}"] { XCTAssertThrowsError(try sealed.erase(account, name), name) }
    try FileManager.default.createDirectory(at: root.appendingPathComponent(".aside/x"), withIntermediateDirectories: true)
    for folder in [root.path, "\(root.path)/store", "\(account)/files", "\(account)/../../..", "\(root.path)/.aside/x", "", "/etc/x/y"] {
      XCTAssertThrowsError(try sealed.add(folder, "f9", key, "b1", 0, Data(count: 1), last: true), folder)
    }
    let outside = root.deletingLastPathComponent().appendingPathComponent("outside")
    try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: root.appendingPathComponent("store/eva"), withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("store/eva/files"), withDestinationURL: outside)
    XCTAssertThrowsError(try sealed.add(root.appendingPathComponent("store/eva").path, "f1", key, "b1", 0, Data(), last: true))
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: outside.path), [])
  }
}
