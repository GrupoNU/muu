import CryptoKit
import XCTest

final class DeviceTests: XCTestCase {
  private let signIn = "a-sign-in"

  override func setUpWithError() throws {
    for name in try DeviceKeys.names() { try DeviceKeys.delete(name) }
  }

  func testAKeySignsWhatItsPublicHalfVerifies() throws {
    let made = try DeviceKeys.create(signIn)
    let text = Data("header.payload".utf8)
    let key = try P256.Signing.PublicKey(x963Representation: Data([4]) + made.x + made.y)
    let signature = try P256.Signing.ECDSASignature(derRepresentation: DeviceKeys.sign(signIn, text))
    XCTAssertTrue(key.isValidSignature(signature, for: text))
    XCTAssertFalse(key.isValidSignature(signature, for: Data("header.other".utf8)))
    let read = try XCTUnwrap(DeviceKeys.read(signIn))
    XCTAssertEqual(read.x + read.y, made.x + made.y)
  }

  /// It must never say "enclave" of a key that is not in one.
  func testItSaysWhereTheKeyIs() throws {
    #if targetEnvironment(simulator)
      XCTAssertEqual(try DeviceKeys.create(signIn).storage, "software")
    #else
      XCTAssertEqual(try DeviceKeys.create(signIn).storage, "enclave")
      var error: Unmanaged<CFError>?
      XCTAssertNil(SecKeyCopyExternalRepresentation(try XCTUnwrap(DeviceKeys.find(signIn)), &error))
    #endif
  }

  func testAKeyStaysOnThisPhone() throws {
    _ = try DeviceKeys.create(signIn)
    var found: CFTypeRef?
    let query: [CFString: Any] = [kSecClass: kSecClassKey, kSecReturnAttributes: true, kSecMatchLimit: kSecMatchLimitAll]
    XCTAssertEqual(SecItemCopyMatching(query as CFDictionary, &found), errSecSuccess)
    let items = try XCTUnwrap(found as? [[CFString: Any]])
    XCTAssertFalse(items.isEmpty)
    for item in items {
      XCTAssertEqual(item[kSecAttrAccessible] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
      XCTAssertNotEqual(item[kSecAttrSynchronizable] as? Bool, true)
    }
  }

  func testMakingItAgainReplacesIt() throws {
    let first = try DeviceKeys.create(signIn)
    let second = try DeviceKeys.create(signIn)
    XCTAssertNotEqual(first.x, second.x)
    XCTAssertEqual(try DeviceKeys.read(signIn)?.x, second.x)
    XCTAssertEqual(try DeviceKeys.names(), [signIn])
  }

  func testOneThatIsNotThereIsNoError() throws {
    XCTAssertNil(try DeviceKeys.read(signIn))
    XCTAssertEqual(try DeviceKeys.names(), [])
    XCTAssertNoThrow(try DeviceKeys.delete(signIn))
    XCTAssertThrowsError(try DeviceKeys.sign(signIn, Data())) { error in
      XCTAssertEqual((error as? DeviceFailure)?.code, "ERR_KEY_MISSING")
    }
  }

  func testKeysAreOnlyListedAndErasedByTheirName() throws {
    for name in ["one", "two"] { _ = try DeviceKeys.create(name) }
    // Of somebody else in the same app.
    let other: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits: 256,
      kSecPrivateKeyAttrs: [kSecAttrIsPermanent: true, kSecAttrApplicationTag: Data("other".utf8)] as [CFString: Any],
    ]
    XCTAssertNotNil(SecKeyCreateRandomKey(other as CFDictionary, nil))
    XCTAssertEqual(try DeviceKeys.names().sorted(), ["one", "two"])
    try DeviceKeys.delete("one")
    XCTAssertEqual(try DeviceKeys.names(), ["two"])
    let theirs: [CFString: Any] = [kSecClass: kSecClassKey, kSecAttrApplicationTag: Data("other".utf8)]
    XCTAssertEqual(SecItemDelete(theirs as CFDictionary), errSecSuccess)
  }

  /// What is in the Keychain outlives the app: a new installation finds it, and nothing else tells it so.
  func testOnlyANewInstallationTakesTheKeysOfTheFormerOne() throws {
    let suite = "muu.tests.\(UUID().uuidString)"
    let settings = try XCTUnwrap(UserDefaults(suiteName: suite))
    let keys = SealingKeys("muu.device.tests")
    let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let folder = base.appendingPathComponent("mail")
    defer {
      settings.removePersistentDomain(forName: suite)
      chmod(base.path, 0o700)
      try? FileManager.default.removeItem(at: base)
      try? keys.deleteAll()
    }
    func start() throws { try FormerInstallation.forget("installed", in: settings, folder: folder, keys: keys) }
    try keys.deleteAll()
    try keys.create("one")
    // The settings say that it is new, and the folder that it is not.
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try start()
    XCTAssertEqual(try keys.names(), ["one"])
    // The other way round.
    try FileManager.default.removeItem(at: folder)
    try start()
    XCTAssertEqual(try keys.names(), ["one"])
    // The disk does not say: nothing goes, and it is asked again.
    settings.removeObject(forKey: "installed")
    chmod(base.path, 0)
    XCTAssertThrowsError(try start())
    XCTAssertEqual(try keys.names(), ["one"])
    XCTAssertFalse(settings.bool(forKey: "installed"))
    chmod(base.path, 0o700)
    try start()
    XCTAssertEqual(try keys.names(), [])
    XCTAssertTrue(settings.bool(forKey: "installed"))
  }

  /// A server, or a machine in front of it, that says to keep everything.
  func testNothingOfWhatAServerSaysIsKept() throws {
    let canary = try Canary()
    defer { canary.stop() }
    let date = DateFormatter()
    date.locale = Locale(identifier: "en_US_POSIX")
    date.timeZone = TimeZone(identifier: "GMT")
    date.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
    let today = date.string(from: Date())
    canary.answer { _ in
      Canary.Answer(status: "200 OK", headers: ["Date: \(today)", "Cache-Control: public, max-age=86400", "Set-Cookie: seen=1; Max-Age=86400"], body: Data("Dear Luis".utf8))
    }
    let url = try XCTUnwrap(URL(string: "\(canary.url)/mail"))
    URLCache.shared.removeAllCachedResponses()
    /// How many times two requests get to the server.
    func arrivals(_ settings: URLSessionConfiguration) -> Int {
      canary.forget()
      let session = URLSession(configuration: settings)
      defer { session.invalidateAndCancel() }
      for _ in 0..<2 {
        let answered = expectation(description: "answered")
        session.dataTask(with: url) { _, _, _ in answered.fulfill() }.resume()
        wait(for: [answered], timeout: 20)
        // The system keeps it a moment later.
        Thread.sleep(forTimeInterval: 1)
      }
      return canary.asked.count
    }
    XCTAssertEqual(arrivals(PrivateNetwork.settings()), 2)
    XCTAssertNil(URLCache.shared.cachedResponse(for: URLRequest(url: url)))
    XCTAssertEqual(HTTPCookieStorage.shared.cookies(for: url) ?? [], [])
    // The system's own way does keep it: this would have seen it.
    XCTAssertEqual(arrivals(.default), 1)
    XCTAssertEqual(HTTPCookieStorage.shared.cookies(for: url)?.count, 1)
    URLCache.shared.removeAllCachedResponses()
    HTTPCookieStorage.shared.removeCookies(since: .distantPast)
  }

  /// Against the real resolver. A machine without a network says nothing about this code.
  func testTheSystemAnswersForAName() throws {
    let result = try ask("_imaps._tcp.gmail.com")
    guard case .success(let records) = result else { throw XCTSkip("no DNS here: \(result)") }
    let record = try XCTUnwrap(records.first)
    // Priority, weight, port and a name (RFC 2782).
    XCTAssertEqual(Int(record[4]) << 8 | Int(record[5]), 993)
    XCTAssertNotNil(record.range(of: Data("gmail".utf8)))
  }

  func testANameWithoutRecordsIsAnEmptyAnswer() throws {
    let result = try ask("_jmap._tcp.nothing-here.invalid")
    guard case .success(let records) = result else { throw XCTSkip("no DNS here: \(result)") }
    XCTAssertEqual(records, [])
  }

  private func ask(_ name: String) throws -> Result<[Data], DeviceFailure> {
    let answered = expectation(description: "answered once")
    var result: Result<[Data], DeviceFailure>?
    SrvQuery.start(name) {
      result = $0
      answered.fulfill()
    }
    wait(for: [answered], timeout: 10)
    return try XCTUnwrap(result)
  }
}
