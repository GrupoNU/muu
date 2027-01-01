import CryptoKit
import UniformTypeIdentifiers
import XCTest

/// What the share sheet takes from any app, and what the app finds of it: with the real folder, the real
/// Keychain and what iOS really hands over, but for its being two processes.
final class SharingTests: XCTestCase {
  private let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).resolvingSymlinksInPath()
  private var root: URL { base.appendingPathComponent("arriving") }
  private lazy var box = Letterbox(root: root)
  private let latch = LatchKey("door.tests")
  private let keys = SealingKeys("muu.writing.share.tests")
  private lazy var files = WritingFiles(root: base.appendingPathComponent("writing"), mail: base.appendingPathComponent("mail"), keys: keys)
  private var now: Int64 = 1_000_000_000

  override func setUpWithError() throws {
    try keys.deleteAll()
    try latch.delete()
    try FileManager.default.createDirectory(at: base.appendingPathComponent("theirs"), withIntermediateDirectories: true)
    try box.open(latch)
    ShareSay.isSpanish = true
  }

  override func tearDown() {
    try? keys.deleteAll()
    try? latch.delete()
    try? FileManager.default.removeItem(at: base)
  }

  // ---------------------------------------------------------------------------

  /// A file of the other app.
  private func file(_ name: String, _ bytes: Data) throws -> URL {
    let url = base.appendingPathComponent("theirs").appendingPathComponent(name)
    try bytes.write(to: url)
    return url
  }

  private func item(_ providers: [NSItemProvider], title: String? = nil, text: String? = nil) -> NSExtensionItem {
    let item = NSExtensionItem()
    item.attachments = providers
    item.attributedTitle = title.map { NSAttributedString(string: $0) }
    item.attributedContentText = text.map { NSAttributedString(string: $0) }
    return item
  }

  @discardableResult
  private func share(_ items: [NSExtensionItem], ours: [URL]? = nil) throws -> Bool {
    // Not on the thread of the screen, as the sheet does.
    let done = expectation(description: "taken")
    var result: Result<Bool, Error>?
    let sharing = Sharing(box, ours: ours ?? [root], now: { self.now })
    DispatchQueue.global().async {
      result = Result { try sharing.take(items) }
      done.fulfill()
    }
    wait(for: [done], timeout: 60)
    return try XCTUnwrap(result).get()
  }

  /// The app, opened.
  private func open() -> Arrivals {
    let arrivals = Arrivals(files, shared: (box, latch)) { [unowned self] in now }
    arrivals.settled()
    return arrivals
  }

  private func all(_ arrivals: Arrivals) throws -> [Arrival] { try JSONDecoder().decode([Arrival].self, from: Data(arrivals.list().utf8)) }
  private func bytes(_ path: String) throws -> Data { try Data(contentsOf: files.file(path)) }
  private func waiting() throws -> [String] { try FileManager.default.contentsOfDirectory(atPath: root.path).filter { $0 != "half" } }

  // ---------------------------------------------------------------------------
  // from one to the other
  // ---------------------------------------------------------------------------

  func testWordsPicturesAndFilesArriveWholeAndNothingStaysBehind() throws {
    let long = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 7) })
    let pdf = try XCTUnwrap(NSItemProvider(contentsOf: file("Plano.pdf", long)))
    let empty = try XCTUnwrap(NSItemProvider(contentsOf: file("vacio.txt", Data())))
    let whole = try share([
      item([NSItemProvider(item: URL(string: "https://example.com/casas?a=1")! as NSURL, typeIdentifier: UTType.url.identifier), pdf, empty], title: "Casas", text: "Mirá esto")
    ])
    XCTAssertTrue(whole)
    XCTAssertEqual(try waiting().count, 1)
    let arrivals = open()
    let one = try XCTUnwrap(all(arrivals).first)
    XCTAssertEqual([one.subject, one.text, one.link], ["Casas", "Mirá esto\nhttps://example.com/casas?a=1", ""])
    XCTAssertEqual(one.files.map { [$0.state, $0.name, $0.type, "\($0.size)"] }, [["here", "Plano.pdf", "application/pdf", "300000"], ["here", "vacio.txt", "text/plain", "0"]])
    XCTAssertEqual(one.files.map(\.path), ["arrived/\(one.id)/0", "arrived/\(one.id)/1"])
    XCTAssertEqual(try bytes(one.files[0].path), long)
    XCTAssertEqual(try bytes(one.files[1].path), Data())
    XCTAssertEqual(try waiting(), [])
    // It is the app's now, also after it is closed.
    XCTAssertEqual(try all(open()), [one])
  }

  /// With what it has in its hands, the share sheet reads nothing: neither its own nor what was there.
  func testNothingInTheFolderIsInClearNorHasWhatOpensIt() throws {
    let text = Data("Zanahorias de la huerta".utf8)
    try share([item([try XCTUnwrap(NSItemProvider(contentsOf: file("Zanahorias.bin", text)))], title: "Zanahorias", text: "Zanahorias")])
    let found = try XCTUnwrap(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)).compactMap { $0 as? URL }
    XCTAssertEqual(Set(found.map(\.lastPathComponent)).subtracting(try waiting()), ["half", "about", "key", "0"])
    for one in found where !one.hasDirectoryPath {
      XCTAssertNil(try Data(contentsOf: one).range(of: Data("anahoria".utf8)), one.lastPathComponent)
    }
    // The half that hangs there is one that closes.
    let half = try XCTUnwrap(Data(contentsOf: root.appendingPathComponent("half")))
    XCTAssertNoThrow(try P256.KeyAgreement.PublicKey(x963Representation: half))
    XCTAssertEqual(try URL(fileURLWithPath: root.path).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    // Without the key of the app nobody opens it.
    try latch.delete()
    XCTAssertEqual(try all(open()).count, 0)
  }

  func testWhatWasTouchedOrChangedOfPlaceIsNotOpened() throws {
    let parcel = Parcel()
    let plain = Data((0..<200_000).map { UInt8(truncatingIfNeeded: $0) })
    func sealed(_ name: String = "0", with one: Parcel? = nil) throws -> Data {
      let (from, to) = (try file("plain", plain), base.appendingPathComponent(UUID().uuidString))
      FileManager.default.createFile(atPath: to.path, contents: nil)
      XCTAssertEqual(try (one ?? parcel).seal(name, FileHandle(forReadingFrom: from), to: FileHandle(forWritingTo: to), most: .max, room: .max), 200_000)
      return try Data(contentsOf: to)
    }
    func opened(_ bytes: Data, _ name: String = "0") throws -> Data {
      let (from, to) = (try file("sealed", bytes), base.appendingPathComponent(UUID().uuidString))
      FileManager.default.createFile(atPath: to.path, contents: nil)
      _ = try parcel.open(name, FileHandle(forReadingFrom: from), to: FileHandle(forWritingTo: to))
      return try Data(contentsOf: to)
    }
    let good = try sealed()
    let block = Parcel.block + 16
    XCTAssertEqual(good.count, 200_000 + 4 * 16)
    XCTAssertEqual(try opened(good), plain)
    XCTAssertThrowsError(try opened(good, "1"), "of another file")
    XCTAssertThrowsError(try opened(sealed(with: Parcel())), "of another parcel")
    XCTAssertThrowsError(try opened(good.prefix(block)), "cut where a block ends")
    XCTAssertThrowsError(try opened(good.prefix(good.count - 1)))
    XCTAssertThrowsError(try opened(Data()))
    XCTAssertThrowsError(try opened(good + Data(count: 20)))
    XCTAssertThrowsError(try opened(good[block..<2 * block] + good[..<block] + good[(2 * block)...]), "out of order")
    for at in [0, block - 1, good.count - 1] {
      var changed = good
      changed[at] ^= 1
      XCTAssertThrowsError(try opened(changed), "byte \(at)")
    }
    // One that ends where a block does.
    let exact = try file("exact", Data(count: 2 * Parcel.block))
    let to = base.appendingPathComponent("exact.sealed")
    FileManager.default.createFile(atPath: to.path, contents: nil)
    _ = try parcel.seal("0", FileHandle(forReadingFrom: exact), to: FileHandle(forWritingTo: to), most: .max, room: .max)
    XCTAssertEqual(try opened(Data(contentsOf: to)).count, 2 * Parcel.block)
  }

  /// What came whole and is not now is said: the rest of the message is there.
  func testAFileThatDoesNotOpenIsNamedAsLost() throws {
    try share([item([try XCTUnwrap(NSItemProvider(contentsOf: file("a.bin", Data(count: 100))))], text: "Hola")])
    let sealed = root.appendingPathComponent(try XCTUnwrap(waiting().first)).appendingPathComponent("0")
    try Data(count: 116).write(to: sealed)
    let one = try XCTUnwrap(all(open()).first)
    XCTAssertEqual([one.text, one.files[0].state, one.files[0].name], ["Hola", "unreadable", "a.bin"])
    XCTAssertFalse(FileManager.default.fileExists(atPath: try files.file(one.files[0].path).path))
  }

  // ---------------------------------------------------------------------------
  // limits
  // ---------------------------------------------------------------------------

  func testNoMoreThanFits() throws {
    let whole = try share([item([], title: String(repeating: "t", count: 20_000), text: String(repeating: "x", count: 300_000))])
    XCTAssertFalse(whole)
    now += 1
    let many = try (0..<33).map { try XCTUnwrap(NSItemProvider(contentsOf: file("f\($0).bin", Data([UInt8($0)])))) }
    XCTAssertFalse(try share([item(many)]))
    let all = try self.all(open())
    XCTAssertEqual([all[0].subject.count, all[0].text.count], [10_000, 200_000])
    XCTAssertTrue(all[0].cut)
    XCTAssertEqual([all[1].files.count, all[1].refused], [30, 3])
    XCTAssertEqual(try bytes(all[1].files[29].path), Data([29]))
  }

  func testAFileThatIsTooLargeIsSaidAndTheOthersCome() throws {
    let large = base.appendingPathComponent("theirs/video.mov")
    FileManager.default.createFile(atPath: large.path, contents: nil)
    let handle = try FileHandle(forWritingTo: large)
    // With nothing in it, and it takes no room.
    try handle.truncate(atOffset: 60_000_000)
    try handle.close()
    XCTAssertFalse(try share([item([try XCTUnwrap(NSItemProvider(contentsOf: large)), try XCTUnwrap(NSItemProvider(contentsOf: file("nota.txt", Data("hola".utf8))))])]))
    let one = try XCTUnwrap(all(open()).first)
    XCTAssertEqual(one.files.map { [$0.name, $0.state] }, [["video.mov", "tooLarge"], ["nota.txt", "here"]])
  }

  func testWhoeverSharesWithoutStoppingDoesNotFillThePhone() throws {
    for n in 0..<5 {
      now += 1
      try share([item([], text: "n\(n)")])
    }
    XCTAssertThrowsError(try share([item([], text: "one more")])) { XCTAssertTrue($0 is Letterbox.Full) }
    let arrivals = open()
    XCTAssertEqual(try all(arrivals).map(\.text), ["n0", "n1", "n2", "n3", "n4"])
    // More may be shared now, and it waits outside until one of those goes.
    now += 1
    try share([item([], text: "n5")])
    arrivals.collect()
    arrivals.settled()
    XCTAssertEqual(try all(arrivals).count, 5)
    XCTAssertEqual(try waiting().count, 1)
    arrivals.close(try all(arrivals)[0].id)
    arrivals.settled()
    XCTAssertEqual(try all(arrivals).map(\.text), ["n1", "n2", "n3", "n4", "n5"])
    XCTAssertEqual(try waiting(), [])
  }

  func testWhatNobodyOpenedInADayGoes() throws {
    try share([item([], text: "old")])
    now += Arrival.keptFor + 1
    XCTAssertEqual(try all(open()).count, 0)
    XCTAssertEqual(try waiting(), [])
  }

  /// A sheet that was closed in the middle, and a folder that somebody left there.
  func testOneThatIsNotWholeIsNotFound() throws {
    let making = try box.begin()
    _ = try making.add(0, FileHandle(forReadingFrom: file("a", Data(count: 9))), most: 100, room: 100)
    let odd = root.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: odd, withIntermediateDirectories: true)
    XCTAssertEqual(try all(open()).count, 0)
    XCTAssertEqual(try waiting().count, 2, "it may be one that is being made, or a phone that cannot open anything now")
    for name in try waiting() { try FileManager.default.setAttributes([.creationDate: Date(timeIntervalSinceNow: -90_000)], ofItemAtPath: root.appendingPathComponent(name).path) }
    _ = open()
    XCTAssertEqual(try waiting(), [])
  }

  // ---------------------------------------------------------------------------
  // whoever should not
  // ---------------------------------------------------------------------------

  /// Another app names a file that this program can read and it cannot.
  func testAFileThatIsOursIsNotTaken() throws {
    try share([item([], text: "de otra vez")])
    let inside = root.appendingPathComponent(try XCTUnwrap(waiting().first)).appendingPathComponent("about")
    let link = base.appendingPathComponent("theirs/link")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: inside)
    for url in [inside, root.appendingPathComponent("half"), link, root.appendingPathComponent("../arriving/half")] {
      // Only where it is: with this kind alone it is the share sheet that reads it.
      let named = NSItemProvider(item: url as NSURL, typeIdentifier: UTType.fileURL.identifier)
      XCTAssertFalse(try share([item([named])]), url.path)
    }
    XCTAssertEqual(try all(open()).flatMap(\.files).map(\.state), Array(repeating: "unreadable", count: 4))
    // One that is not ours is, the same way.
    let named = NSItemProvider(item: try file("nota.txt", Data("hola".utf8)) as NSURL, typeIdentifier: UTType.fileURL.identifier)
    now += 1
    try FileManager.default.removeItem(at: base.appendingPathComponent("writing"))
    XCTAssertTrue(try share([item([named])]))
    XCTAssertEqual(try all(open()).last?.files.first?.state, "here")
  }

  func testAFolderAndAFileThatIsNotThereAreNotTaken() throws {
    let folder = base.appendingPathComponent("theirs/Carta.pages")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    for url in [folder, base.appendingPathComponent("theirs/nothing.txt")] {
      XCTAssertFalse(try share([item([NSItemProvider(item: url as NSURL, typeIdentifier: UTType.fileURL.identifier)])]))
    }
    XCTAssertEqual(try all(open()).flatMap(\.files).map(\.state), ["unreadable", "unreadable"])
  }

  func testWordsAreWordsAndALinkThatWritesAMailIsALink() throws {
    try share([item([NSItemProvider(object: "Hola Bea" as NSString)], text: "Hola Bea")])
    now += 1
    try share([item([NSItemProvider(item: URL(string: "mailto:bea@example.com?subject=Hola")! as NSURL, typeIdentifier: UTType.url.identifier)])])
    let all = try self.all(open())
    XCTAssertEqual([all[0].text, "\(all[0].files.count)"], ["Hola Bea", "0"])
    XCTAssertEqual([all[1].link, all[1].text], ["mailto:bea@example.com?subject=Hola", ""])
  }

  func testThePersonMayLeaveAndNothingStays() throws {
    let sharing = Sharing(box, ours: [], now: { self.now })
    // An app that never gives what it offers.
    let never = NSItemProvider()
    never.registerFileRepresentation(forTypeIdentifier: UTType.pdf.identifier, fileOptions: [], visibility: .all) { _ in nil }
    let items = [item([never], text: "x")]
    let done = expectation(description: "left")
    var result: Result<Bool, Error>?
    DispatchQueue.global().async {
      result = Result { try sharing.take(items) }
      done.fulfill()
    }
    Thread.sleep(forTimeInterval: 1)
    sharing.leave()
    wait(for: [done], timeout: 10)
    XCTAssertThrowsError(try XCTUnwrap(result).get()) { XCTAssertTrue($0 is Sharing.Left) }
    XCTAssertEqual(try waiting(), [])
  }

  // ---------------------------------------------------------------------------
  // orders
  // ---------------------------------------------------------------------------

  func testAnOrderToEraseTakesWhatWaitsHereAndThere() throws {
    try share([item([], text: "uno")])
    let arrivals = open()
    now += 1
    try share([item([], text: "dos")])
    let (before, kept) = (try Data(contentsOf: root.appendingPathComponent("half")), try waiting())
    XCTAssertEqual(kept.count, 1)
    now += 1
    arrivals.clear([])
    arrivals.settled()
    arrivals.collect()
    arrivals.settled()
    XCTAssertEqual(try all(arrivals).count, 0)
    XCTAssertEqual(try waiting(), [])
    // Another key: what somebody may have copied of the folder opens with none.
    XCTAssertNotEqual(try Data(contentsOf: root.appendingPathComponent("half")), before)
    now += 1
    try share([item([], text: "tres")])
    XCTAssertEqual(try all(open()).map(\.text), ["tres"])
  }

  func testBeforeTheAppIsOpenedNothingIsTaken() throws {
    try FileManager.default.removeItem(at: root)
    XCTAssertThrowsError(try share([item([], text: "x")])) { XCTAssertTrue($0 is Letterbox.Closed) }
    // A new installation: the Keychain kept the key of the former one, and it is not used.
    let former = try latch.half()
    try box.open(latch)
    XCTAssertNotEqual(try latch.half(), former)
  }

  func testTheSheetSaysItInBothLanguages() {
    for one in ShareSay.allCases {
      ShareSay.isSpanish = true
      let spanish = one.text
      ShareSay.isSpanish = false
      XCTAssertNotEqual(one.text, spanish)
    }
  }
}
