import XCTest

/// The field, as somebody uses it: through the same calls the keyboard makes.
final class WritingFieldTests: XCTestCase {
  private var window: UIWindow!
  private var page: UIScrollView!
  private var field: WritingField!
  private var text = ""
  private var spans: [Looks.Span] = []
  private var state = WritingField.State()
  private var height: CGFloat = 0

  override func setUpWithError() throws {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    window = UIWindow(windowScene: scene)
    window.rootViewController = UIViewController()
    window.makeKeyAndVisible()
    page = UIScrollView(frame: CGRect(x: 0, y: 0, width: 300, height: 200))
    window.rootViewController?.view.addSubview(page)
    field = WritingField(frame: CGRect(x: 0, y: 0, width: 300, height: 100))
    page.addSubview(field)
    field.onWrite = { [unowned self] in (text, spans) = ($0, $1) }
    field.onStyles = { [unowned self] in state = $0 }
    field.onHeight = { [unowned self] in height = $0 }
    field.repaint()
    field.layoutIfNeeded()
    field.takeFocus()
  }

  override func tearDown() {
    window.isHidden = true
    window = nil
  }

  private func type(_ words: String) { for letter in words { field.input.insertText(String(letter)) } }
  private func select(_ start: Int, _ end: Int) { field.input.selectedRange = NSRange(location: start, length: end - start) }
  private func span(_ style: String, _ start: Int, _ end: Int, _ value: String? = nil) -> Looks.Span {
    Looks.Span(start: start, end: end, style: style, value: value)
  }

  func testWhatIsTypedIsTold() {
    type("Dear Luis")
    XCTAssertEqual(text, "Dear Luis")
    XCTAssertEqual(spans, [])
  }

  func testAStyleGoesOnWhatIsSelectedAndOffWhenAllOfItHasIt() {
    type("one two")
    select(4, 7)
    field.toggle("bold", nil)
    XCTAssertEqual(spans, [span("bold", 4, 7)])
    XCTAssertEqual(state.styles, ["bold"])
    XCTAssertTrue(state.selected)
    let font = field.input.textStorage.attribute(.font, at: 5, effectiveRange: nil) as? UIFont
    XCTAssertEqual(font?.fontDescriptor.symbolicTraits.contains(.traitBold), true)
    select(0, 7)
    XCTAssertEqual(state.styles, [])
    field.toggle("bold", nil)
    XCTAssertEqual(spans, [span("bold", 0, 7)])
    field.toggle("bold", nil)
    XCTAssertEqual(spans, [])
  }

  func testAStyleChosenWithNothingSelectedIsOfWhatIsTypedNext() {
    type("a ")
    field.toggle("italic", nil)
    XCTAssertEqual(state.styles, ["italic"])
    type("bc")
    XCTAssertEqual(spans, [span("italic", 2, 4)])
    field.toggle("italic", nil)
    type("d")
    XCTAssertEqual(spans, [span("italic", 2, 4)])
    XCTAssertEqual(text, "a bcd")
  }

  func testAWordThatIsCorrectedKeepsItsLook() {
    type("teh cat")
    select(0, 3)
    field.toggle("bold", nil)
    let input = field.input
    let range = input.textRange(from: input.beginningOfDocument, to: input.position(from: input.beginningOfDocument, offset: 3)!)!
    input.replace(range, withText: "the")
    type("")
    select(7, 7)
    type("s")
    XCTAssertEqual(text, "the cats")
    XCTAssertEqual(spans, [span("bold", 0, 3)])
  }

  func testALinkEndsWhereItsTextDoes() {
    type("see ")
    field.toggle("link", "https://example.com/")
    XCTAssertEqual(text, "see example.com")
    type(" now")
    XCTAssertEqual(spans, [span("link", 4, 15, "https://example.com/")])
    select(5, 5)
    XCTAssertEqual(state.link, "https://example.com/")
  }

  func testAListGoesOnWithEachLineAndEndsWithAnEmptyOne() {
    type("eggs")
    field.toggle("bullet", nil)
    XCTAssertEqual(text, "\u{2022} eggs")
    XCTAssertEqual(state.styles, ["bullet"])
    select(6, 6)
    type("\nmilk")
    XCTAssertEqual(text, "\u{2022} eggs\n\u{2022} milk")
    type("\n\n")
    XCTAssertEqual(text, "\u{2022} eggs\n\u{2022} milk\n")
    select(0, (text as NSString).length)
    field.toggle("bullet", nil)
    XCTAssertEqual((text as NSString).substring(to: 6), "\u{2022} eggs", "the empty line had none, so all of them get one")
    field.toggle("bullet", nil)
    XCTAssertEqual(text, "eggs\nmilk\n")
  }

  func testWhatIsPastedComesInAsText() {
    let look = NSMutableAttributedString(string: "red", attributes: [.foregroundColor: UIColor.red, .font: UIFont.systemFont(ofSize: 40)])
    look.append(NSAttributedString(attachment: NSTextAttachment(image: UIImage(systemName: "star")!)))
    type("a")
    // Whoever puts it there, and however: this is under every door.
    field.input.textStorage.insert(look, at: 1)
    field.textViewDidChange(field.input)
    XCTAssertEqual(text, "ared")
    XCTAssertEqual(spans, [])
    field.input.textStorage.enumerateAttributes(in: NSRange(location: 0, length: 4)) { attributes, _, _ in
      XCTAssertNil(attributes[.attachment])
      XCTAssertEqual((attributes[.font] as? UIFont)?.pointSize, (field.input.typingAttributes[.font] as? UIFont)?.pointSize)
      XCTAssertEqual(attributes[.foregroundColor] as? UIColor, field.ink)
    }
    XCTAssertFalse(field.input.allowsEditingTextAttributes)
  }

  func testLettersThatTakeTwoUnitsAreCountedAsJavaScriptDoes() {
    type("\u{1F404}x")
    select(2, 3)
    field.toggle("underline", nil)
    XCTAssertEqual(spans, [span("underline", 2, 3)])
    field.input.deleteBackward()
    XCTAssertEqual(text, "\u{1F404}")
    field.input.deleteBackward()
    XCTAssertEqual(text, "")
    XCTAssertEqual(spans, [])
  }

  func testUndoingGivesBackTheTextAndTheSpansFit() {
    type("one two")
    select(0, 3)
    field.toggle("bold", nil)
    select(0, 7)
    field.input.insertText("x")
    field.input.undoManager?.undo()
    XCTAssertTrue(spans.allSatisfy { $0.end <= (text as NSString).length }, "\(text) \(spans)")
  }

  func testItIsAsTallAsItsTextAndThePageFollowsTheCaret() {
    field.set("Dear Luis", [span("bold", 0, 4)], caretAtEnd: true)
    XCTAssertEqual(field.input.selectedRange.location, 9)
    let short = height
    XCTAssertGreaterThan(short, 10)
    // As React Native: the page makes room when it is told, that may be a moment after the letter.
    field.onHeight = { [unowned self] told in
      height = told
      field.frame.size.height = max(100, told)
      page.contentSize = field.frame.size
    }
    for _ in 0..<20 { type("\nline") }
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 1))
    XCTAssertGreaterThan(height, short * 15)
    let caret = field.convert(field.input.caretRect(for: field.input.selectedTextRange!.end), to: page)
    XCTAssertTrue(page.bounds.contains(CGPoint(x: caret.midX, y: caret.midY)), "\(caret) \(page.bounds)")
    XCTAssertEqual(spans, [span("bold", 0, 4)])
  }

  func testDressesColoursForADarkScreen() {
    field.dark = true
    field.repaint()
    field.set("red", [span("color", 0, 3, "#ff0000")], caretAtEnd: true)
    var parts: (CGFloat, CGFloat) = (0, 0)
    (field.input.textStorage.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? UIColor)?.getRed(&parts.0, green: &parts.1, blue: nil, alpha: nil)
    XCTAssertEqual(parts.0, 1, accuracy: 0.01)
    XCTAssertEqual(parts.1, 0.45, accuracy: 0.01)
  }
}

/// Links from outside, that wait to be a draft.
final class ArrivalsTests: XCTestCase {
  private var base: URL!
  private let keys = SealingKeys("muu.writing.tests")
  private var files: WritingFiles!
  private var now: Int64 = 1_000_000

  override func setUpWithError() throws {
    try keys.deleteAll()
    base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    files = WritingFiles(root: base.appendingPathComponent("writing"), mail: base.appendingPathComponent("mail"), keys: keys)
  }

  override func tearDown() { try? FileManager.default.removeItem(at: base) }

  /// As after the app was closed.
  private func start() -> Arrivals {
    let arrivals = Arrivals(files) { [unowned self] in now }
    arrivals.settled()
    return arrivals
  }

  private func all(_ arrivals: Arrivals) throws -> [[String: Any]] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: Data(arrivals.list().utf8)) as? [[String: Any]])
  }
  private func links(_ arrivals: Arrivals) throws -> [String] { try all(arrivals).compactMap { $0["link"] as? String } }
  private func ids(_ arrivals: Arrivals) throws -> [String] { try all(arrivals).compactMap { $0["id"] as? String } }

  func testALinkWaitsSealedAndComesBackAfterTheAppWasClosed() throws {
    let arrivals = start()
    var times = 0
    arrivals.onChange { times += 1 }
    arrivals.take(URL(string: "MAILTO:bea@example.com?subject=Hola&attach=/etc/hosts")!)
    XCTAssertEqual(times, 1)
    let one = try XCTUnwrap(all(arrivals).first)
    XCTAssertEqual(one["link"] as? String, "MAILTO:bea@example.com?subject=Hola&attach=/etc/hosts")
    // What src/compose/arrivals.ts reads, and no file.
    XCTAssertEqual(Set(one.keys), ["id", "at", "link", "to", "cc", "bcc", "subject", "text", "files", "refused", "cut"])
    XCTAssertEqual((one["files"] as? [Any])?.count, 0)
    XCTAssertEqual(one["cut"] as? Bool, false)
    arrivals.settled()
    let id = try XCTUnwrap(one["id"] as? String)
    let raw = try Data(contentsOf: base.appendingPathComponent("writing/arrived/\(id)/about"))
    XCTAssertNil(raw.range(of: Data("example".utf8)))

    let again = start()
    XCTAssertEqual(try ids(again), [id])
    again.close(id)
    again.settled()
    XCTAssertEqual(try links(again), [])
    XCTAssertEqual(try keys.names(), [], "with the last one goes the key")
    XCTAssertEqual(try links(start()), [])
  }

  func testNothingButALinkThatWritesAMail() throws {
    let arrivals = start()
    for link in ["com.example.muu://settings", "https://example.com/?mailto:a@example.com", "file:///etc/hosts", "mailtox:a@example.com"] {
      arrivals.take(URL(string: link)!)
    }
    XCTAssertEqual(try links(arrivals), [])
  }

  func testWhoeverAsksWithoutStoppingDoesNotFillThePhone() throws {
    let arrivals = start()
    for n in 0..<20 { arrivals.take(URL(string: "mailto:a\(n)@example.com")!) }
    XCTAssertEqual(try links(arrivals), (0..<Arrivals.mostWaiting).map { "mailto:a\($0)@example.com" })
    XCTAssertEqual(arrivals.turnedAway, 15)
    arrivals.clear([])
    arrivals.take(URL(string: "mailto:?body=" + String(repeating: "a", count: 1_000_000))!)
    let long = try XCTUnwrap(all(arrivals).first)
    XCTAssertEqual((long["link"] as? String)?.utf16.count, Arrivals.mostText)
    XCTAssertEqual(long["cut"] as? Bool, true)
  }

  func testWhatNobodyOpenedInADayGoesAndSoDoesWhatCannotBeRead() throws {
    let arrivals = start()
    arrivals.take(URL(string: "mailto:a@example.com")!)
    arrivals.settled()
    try FileManager.default.createDirectory(at: base.appendingPathComponent("writing/arrived/broken"), withIntermediateDirectories: true)
    try Data("x".utf8).write(to: base.appendingPathComponent("writing/arrived/broken/about"))
    now += Arrivals.keptFor
    XCTAssertEqual(try links(start()), ["mailto:a@example.com"])
    XCTAssertEqual(try files.list("arrived").count, 1)
    now += 1
    XCTAssertEqual(try links(start()), [])
    XCTAssertEqual(try files.list("arrived"), [])
  }

  func testAnOrderTakesAllButWhatIsOfSomebodyWhoStaysAlsoBeforeItWasRead() throws {
    let before = start()
    for name in ["a", "b"] { before.take(URL(string: "mailto:\(name)@example.com")!) }
    before.settled()
    let kept = try ids(before)[1]
    // Closed, and opened again: the order comes before the disk was read.
    let arrivals = Arrivals(files) { [unowned self] in now }
    arrivals.clear([kept])
    arrivals.settled()
    XCTAssertEqual(try links(arrivals), ["mailto:b@example.com"])
    XCTAssertEqual(try files.list("arrived"), [kept])
    arrivals.clear([])
    arrivals.settled()
    XCTAssertEqual(try links(start()), [])
  }
}

final class WritingFilesTests: XCTestCase {
  private var base: URL!
  private let keys = SealingKeys("muu.writing.tests")
  private var files: WritingFiles!

  override func setUpWithError() throws {
    try keys.deleteAll()
    base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    files = WritingFiles(root: base.appendingPathComponent("writing"), mail: base.appendingPathComponent("mail"), keys: keys)
  }

  override func tearDown() { try? FileManager.default.removeItem(at: base) }

  func testADraftIsSealedReadAndErasedWithItsKey() throws {
    XCTAssertNil(try files.unseal("s1/d1.draft"))
    try files.seal("s1/d1.draft", "Dear Luis")
    try files.seal("s1/d1.draft", "Dear Luis, and Ana")
    try files.seal("s2/d1.draft", "Dear Eva")
    XCTAssertEqual(try files.unseal("s1/d1.draft"), "Dear Luis, and Ana")
    let raw = base.appendingPathComponent("writing/s1/d1.draft")
    XCTAssertNil(try Data(contentsOf: raw).range(of: Data("Dear".utf8)))
    XCTAssertEqual(try base.appendingPathComponent("writing").resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    // One is not another, though the key is the same.
    try FileManager.default.copyItem(at: raw, to: base.appendingPathComponent("writing/s1/d2.draft"))
    XCTAssertThrowsError(try files.unseal("s1/d2.draft"))
    try Data("half".utf8).write(to: base.appendingPathComponent("writing/s1/d3.draft.new"))
    XCTAssertEqual(try files.list("s1").sorted(), ["d1.draft", "d2.draft"])
    XCTAssertEqual(try files.list("").sorted(), ["s1", "s2"])
    XCTAssertTrue(try files.erase("s1"))
    XCTAssertEqual(try keys.names(), ["s2"])
    XCTAssertNil(try files.unseal("s1/d1.draft"))
    XCTAssertEqual(try files.unseal("s2/d1.draft"), "Dear Eva")
  }

  func testWithoutItsKeyADraftSaysSoAndIsNotEmpty() throws {
    try files.seal("s1/d1.draft", "Dear Luis")
    try keys.deleteAll()
    XCTAssertThrowsError(try files.unseal("s1/d1.draft"))
  }

  func testNoPathLeavesTheFolderAndOfTheMailOnlyWhatGoesOut() throws {
    let account = base.appendingPathComponent("mail/st/a1")
    try FileManager.default.createDirectory(at: account, withIntermediateDirectories: true)
    try Data("db".utf8).write(to: account.appendingPathComponent("own.db"))
    for path in ["", "..", "../mail/st/a1/own.db", "s1/../../mail/st/a1/own.db", "mail/st/a1/outgoing/../own.db", "mail/../../x/outgoing/y"] {
      XCTAssertThrowsError(try files.erase(path), path)
    }
    // Not one of the mail's: it is taken as a name in the folder of what is written.
    XCTAssertEqual(try files.size("mail/st/a1/own.db"), -1)
    XCTAssertThrowsError(try files.seal("mail/st/a1/outgoing/d.draft", "x"))
    let source = base.appendingPathComponent("chosen")
    try Data(count: 1000).write(to: source)
    XCTAssertEqual(try files.copyIn(source, "mail/st/a1/outgoing/d1/f1", most: 1000), 1000)
    XCTAssertEqual(try files.size("mail/st/a1/outgoing/d1/f1"), 1000)
    XCTAssertTrue(FileManager.default.fileExists(atPath: account.appendingPathComponent("outgoing/d1/f1").path))
    XCTAssertThrowsError(try files.copyIn(source, "mail/st/a1/outgoing/d1/f2", most: 999)) { XCTAssertEqual(($0 as? WritingFailure)?.code, "ERR_TOO_LARGE") }
    XCTAssertEqual(try files.size("mail/st/a1/outgoing/d1/f2"), -1)
    // An account that was erased does not come back with a file that arrives late.
    try FileManager.default.removeItem(at: account)
    XCTAssertThrowsError(try files.copyIn(source, "mail/st/a1/outgoing/d1/f1", most: 1000))
    XCTAssertFalse(FileManager.default.fileExists(atPath: account.path))
  }

  func testBytesAreFoundReadAndWrittenOver() throws {
    let source = base.appendingPathComponent("photo")
    try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    var bytes = Data(count: 300_000)
    bytes.replaceSubrange(10..<14, with: [0x45, 0xFF, 0x00, 0xE9])
    bytes.replaceSubrange(262_142..<262_146, with: [0x45, 0xFF, 0x00, 0xE9])
    try bytes.write(to: source)
    _ = try files.copyIn(source, "s1/p.files/f1", most: 1e9)
    XCTAssertEqual(try files.search("s1/p.files/f1", ["\u{45}\u{FF}\u{00}\u{E9}", "\u{E9}"]), [0, 10, 1, 13, 0, 262_142, 1, 262_145])
    XCTAssertEqual(try files.read("s1/p.files/f1", 10, 4), "\u{45}\u{FF}\u{00}\u{E9}")
    try files.write("s1/p.files/f1", 11, "\u{01}\u{FE}")
    XCTAssertEqual(try files.read("s1/p.files/f1", 10, 4), "\u{45}\u{01}\u{FE}\u{E9}")
    XCTAssertThrowsError(try files.write("s1/p.files/f1", 299_999, "ab"))
    XCTAssertThrowsError(try files.write("s1/p.files/f1", 0, "\u{100}"))
    XCTAssertThrowsError(try files.read("s1/p.files/f1", 299_999, 2))
    XCTAssertEqual(try files.size("s1/p.files/f1"), 300_000)
  }

  func testAFileGoesUpAndIsNotSentElsewhere() throws {
    let canary = try Canary()
    defer { canary.stop() }
    let source = base.appendingPathComponent("up")
    try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    try Data(count: 200_000).write(to: source)
    var told: Int64 = 0
    let uploads = Uploads { _, bytes in told = bytes }
    func send(_ file: URL, _ answer: Canary.Answer) throws -> Result<Uploads.Answer, WritingFailure> {
      canary.answer { _ in answer }
      let ended = expectation(description: "answered")
      var result: Result<Uploads.Answer, WritingFailure>?
      uploads.start("1", file, "\(canary.url)/upload", ["Content-Type": "image/png", "Authorization": "DPoP x"]) {
        result = $0
        ended.fulfill()
      }
      wait(for: [ended], timeout: 20)
      return try XCTUnwrap(result)
    }
    let good = try send(source, Canary.Answer(status: "201 Created", headers: ["X-One: 1"], body: Data("{}".utf8))).get()
    XCTAssertEqual(good.status, 201)
    XCTAssertEqual(good.body, "{}")
    XCTAssertEqual(good.headers["X-One"], "1")
    XCTAssertEqual(told, 200_000)
    let moved = try send(source, Canary.Answer(status: "302 Found", headers: ["Location: \(canary.url)/elsewhere"])).get()
    XCTAssertEqual(moved.status, 302)
    XCTAssertFalse(canary.asked.contains("/elsewhere"))
    XCTAssertThrowsError(try send(base.appendingPathComponent("none"), Canary.Answer()).get()) { XCTAssertEqual(($0 as? WritingFailure)?.code, "ERR_FILE") }
  }
}
