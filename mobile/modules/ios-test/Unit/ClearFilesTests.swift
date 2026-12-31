import XCTest

/// The rules of modules/muu-mail/jvm-test, on Apple's file system.
final class ClearFilesTests: XCTestCase {
  private var root: URL!
  private var now = Date(timeIntervalSince1970: 1_800_000_000)
  private var files: ClearFiles!
  private var disk: FileManager { .default }

  override func setUpWithError() throws {
    root = disk.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent("mail")
    try disk.createDirectory(at: root, withIntermediateDirectories: true)
    files = ClearFiles(root) { [unowned self] in self.now }
  }

  override func tearDown() { try? disk.removeItem(at: root.deletingLastPathComponent()) }

  private func put(_ paths: String...) throws {
    for path in paths {
      try files.write(path, Data("Dear Luis".utf8), append: false)
      XCTAssertEqual(try files.use(path), 9)
    }
  }

  private func left() -> [String] {
    (disk.enumerator(atPath: root.path)?.allObjects as? [String] ?? [])
      .filter { !$0.hasSuffix(".lent") && (try? disk.attributesOfItem(atPath: root.appendingPathComponent($0).path)[.type] as? FileAttributeType) != .typeDirectory }
      .sorted()
  }

  func testCleaningEverythingLeavesNothingOfAnyAgeAndAtAnyDepth() throws {
    try put("s1/a/one.pdf", "s1/data/x", "s2/b/two.png", "s2/b/.unfinished", "image1.tmp")
    now -= 5
    files.clean(olderThan: 0)
    XCTAssertEqual(files.names(), [])
  }

  func testWhatWasLentStaysForAnHourAndNothingElseOfThatSignIn() throws {
    try put("s1/a/plan.pdf", "s1/b/picture.png", "s1/data/x")
    _ = try files.lend("s1/a/plan.pdf")
    now += ClearFiles.lent - 1
    files.clean(olderThan: 0)
    XCTAssertEqual(left(), ["s1/a/plan.pdf"])
    now += 1
    files.clean(olderThan: 0)
    XCTAssertEqual(files.names(), [])
  }

  func testLentAgainItHasAnotherHour() throws {
    try put("s1/a/plan.pdf")
    for _ in 0..<2 {
      _ = try files.lend("s1/a/plan.pdf")
      now += ClearFiles.lent - 1
    }
    files.clean(olderThan: 0)
    XCTAssertEqual(left(), ["s1/a/plan.pdf"])
  }

  func testAClockThatWasAheadDoesNotKeepAFileUntilItComesTrue() throws {
    try put("s1/a/plan.pdf")
    _ = try files.lend("s1/a/plan.pdf")
    now -= 86_400
    files.clean(olderThan: 0)
    XCTAssertEqual(left(), [])
  }

  func testLeavingAConversationTakesWhatItDrewAndNotWhatAnotherHas() throws {
    try put("s1/a/plan.pdf", "s1/b/picture.png", "s1/data/x", "s1/data/y")
    _ = try files.lend("s1/a/plan.pdf")
    for path in ["s1/a/plan.pdf", "s1/b/picture.png", "s1/data/x", "s1/c/none"] { try files.release(path) }
    XCTAssertEqual(left(), ["s1/a/plan.pdf", "s1/data/y"])
    XCTAssertFalse(disk.fileExists(atPath: root.appendingPathComponent("s1/b").path))
  }

  func testOneThatIsUsedAgainIsAsNewAndTheOldOnesGo() throws {
    try put("s1/a/one.png", "s1/b/two.png")
    now += 3000
    XCTAssertEqual(try files.use("s1/a/one.png"), 9)
    now += 1000
    files.clean(olderThan: 3600)
    XCTAssertEqual(left(), ["s1/a/one.png"])
    XCTAssertEqual(try files.use("s1/b/two.png"), -1)
  }

  func testAnOrderToEraseTakesAlsoWhatWasLent() throws {
    try put("s1/a/plan.pdf")
    _ = try files.lend("s1/a/plan.pdf")
    XCTAssertTrue(try files.erase("s1"))
    XCTAssertEqual(files.names(), [])
    XCTAssertThrowsError(try files.write("s1/a/plan.pdf", Data(count: 1), append: true))
  }

  func testAPieceIsAddedAndWhatIsMovedTakesItsPlace() throws {
    try put("s1/a/.part", "s1/a/plan.pdf")
    try files.write("s1/a/.part", Data(" and Ana".utf8), append: true)
    try files.move("s1/a/.part", "s1/a/plan.pdf")
    XCTAssertEqual(try Data(contentsOf: files.at("s1/a/plan.pdf")), Data("Dear Luis and Ana".utf8))
    XCTAssertEqual(left(), ["s1/a/plan.pdf"])
  }

  func testALinkIsNotFollowedAndNoPathLeavesTheFolder() throws {
    let own = root.deletingLastPathComponent().appendingPathComponent("own")
    try disk.createDirectory(at: own, withIntermediateDirectories: true)
    let outside = own.appendingPathComponent("own.db")
    try Data("Dear Luis".utf8).write(to: outside)
    try put("s1/a/one.png")
    try disk.createSymbolicLink(at: root.appendingPathComponent("s1/link"), withDestinationURL: own)
    for path in ["..", "../own/own.db", "s1/../../own/own.db", "", "s1/link/own.db", "/etc/hosts", "s1//a"] {
      XCTAssertThrowsError(try files.release(path), path)
      XCTAssertThrowsError(try files.write(path, Data(), append: false), path)
    }
    now += 1
    files.clean(olderThan: 0)
    XCTAssertEqual(try Data(contentsOf: outside), Data("Dear Luis".utf8))
    XCTAssertEqual(files.names(), [])
  }
}
