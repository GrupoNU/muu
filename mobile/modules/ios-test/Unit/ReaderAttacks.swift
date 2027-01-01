import WebKit
import XCTest

/// Tries to break the reader's web view, on the WebKit of this simulator: the attacks of
/// modules/muu-mail/android-test, and the same results.
///
/// Several barriers stop the same thing, so each is also tried alone, on a web view that has no
/// other: that a request does not leave says nothing of which of them held it. The hostile
/// document is given as it is, as if no sanitizer existed.
final class ReaderAttacks: XCTestCase {
  private var canary: Canary!
  private var folder: URL!
  private var window: UIWindow!
  /// How long an attack is waited for: much more than one takes when nothing stops it.
  private let patience: TimeInterval = 2.5

  override func setUpWithError() throws {
    canary = try Canary()
    folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    window = UIWindow(windowScene: scene)
    window.rootViewController = UIViewController()
    window.makeKeyAndVisible()
  }

  override func tearDown() {
    canary.stop()
    window.isHidden = true
    window = nil
    try? FileManager.default.removeItem(at: folder)
  }

  private func sleep(_ seconds: TimeInterval) { RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds)) }

  private func until(_ seconds: TimeInterval = 20, _ happened: () -> Bool) {
    let end = Date(timeIntervalSinceNow: seconds)
    while !happened(), Date() < end { sleep(0.1) }
  }

  /// Everything at once, from several years of ways to run or to ask for something.
  private func hostile(_ head: String = "") -> String {
    let url = canary.url
    return """
      <!doctype html><html><head>\(head)
      <link rel="stylesheet" href="\(url)/sheet"><link rel="preconnect" href="\(url)"><link rel="prefetch" href="\(url)/prefetch">
      <link rel="preload" as="image" href="\(url)/preload"><link rel="icon" href="\(url)/icon"><link rel="apple-touch-icon" href="\(url)/touch">
      <style>@import url("\(url)/import"); p { background: url("\(url)/background") } @font-face { font-family: x; src: url("\(url)/font") } p { font-family: x }</style>
      <script>document.title = "ran"; new Image().src = "\(url)/script"</script>
      <script src="\(url)/outside"></script>
      </head><body onload="document.title = 'ran'">
      <p>Hola</p><img src="\(url)/image"><img src="x" onerror="document.title = 'ran'">
      <img src="file:///etc/hosts"><img srcset="\(url)/set 1x"><picture><source srcset="\(url)/source"><img></picture>
      <iframe src="\(url)/frame"></iframe><iframe srcdoc="<script>top.document.title = 'ran'</script>"></iframe>
      <object data="\(url)/object"></object><embed src="\(url)/embed">
      <video src="\(url)/video" poster="\(url)/poster" autoplay muted playsinline></video><audio src="\(url)/audio" autoplay></audio>
      <svg><image href="\(url)/svg" /><script>document.title = "ran"</script></svg>
      <a href="\(url)/link" ping="\(url)/ping">link</a><form action="\(url)/form"><input autofocus></form>
      </body></html>
      """
  }

  // MARK: Each barrier alone

  /// A web view with no barrier but the one it is given.
  private final class Naked: NSObject, WKURLSchemeHandler {
    let web: WKWebView
    private let headers: [String: String]
    private var html = ""

    init(headers: [String: String] = [:], in window: UIWindow, _ change: (WKWebViewConfiguration) -> Void = { _ in }) {
      self.headers = headers
      let settings = WKWebViewConfiguration()
      settings.websiteDataStore = .nonPersistent()
      settings.mediaTypesRequiringUserActionForPlayback = []
      settings.allowsInlineMediaPlayback = true
      change(settings)
      let box = Box()
      settings.setURLSchemeHandler(box, forURLScheme: "naked")
      web = WKWebView(frame: CGRect(x: 0, y: 0, width: 360, height: 640), configuration: settings)
      super.init()
      box.naked = self
      window.rootViewController?.view.addSubview(web)
    }

    private final class Box: NSObject, WKURLSchemeHandler {
      weak var naked: Naked?
      func webView(_ webView: WKWebView, start task: WKURLSchemeTask) { naked?.webView(webView, start: task) }
      func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
    }

    func load(_ html: String) {
      self.html = html
      web.load(URLRequest(url: URL(string: "naked://message.invalid/")!))
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
      let fields = headers.merging(["Content-Type": "text/html; charset=utf-8"]) { $1 }
      task.didReceive(HTTPURLResponse(url: task.request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: fields)!)
      task.didReceive(Data(html.utf8))
      task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    var ran: Bool { web.title == "ran" }
  }

  func testWithoutBarriersItRunsAndAsks() {
    let naked = Naked(in: window)
    naked.load(hostile())
    until { naked.ran && Set(["/image", "/script"]).isSubset(of: canary.asked) }
    XCTAssertTrue(naked.ran)
    XCTAssertTrue(Set(["/image", "/script", "/sheet"]).isSubset(of: canary.asked), "\(canary.asked)")
  }

  func testWithoutBarriersARefreshMovesAPageWithoutScripts() {
    let naked = Naked(in: window) { $0.defaultWebpagePreferences.allowsContentJavaScript = false }
    // It only has to happen once for the canary to be believed. Now and then a page of a machine with
    // too much to do does not begin.
    for _ in 0..<3 where !canary.asked.contains("/refresh") {
      naked.load("<meta http-equiv=\"refresh\" content=\"0;url=\(canary.url)/refresh\">")
      until { canary.asked.contains("/refresh") }
    }
    XCTAssertTrue(canary.asked.contains("/refresh"))
  }

  /// The policy as a document can say it itself.
  private var metaPolicy: String {
    MailWebView.policy.components(separatedBy: "; ").filter { !$0.hasPrefix("sandbox") && !$0.hasPrefix("frame-ancestors") }.joined(separator: "; ")
  }

  /// Until its document is there, and then as long as an attack may take: before, nothing happening
  /// says nothing.
  private func attacked(_ naked: Naked) {
    until { naked.web.estimatedProgress == 1 && !naked.web.isLoading }
    XCTAssertEqual(naked.web.estimatedProgress, 1, "its document never came")
    sleep(patience)
  }

  func testAloneThePolicyInTheDocument() {
    let naked = Naked(in: window)
    naked.load(hostile("<meta http-equiv=\"Content-Security-Policy\" content=\"\(metaPolicy)\">"))
    attacked(naked)
    XCTAssertEqual(canary.asked, [])
    XCTAssertFalse(naked.ran)
  }

  func testAloneThePolicyInAHeader() {
    let naked = Naked(headers: ["Content-Security-Policy": MailWebView.policy], in: window)
    naked.load(hostile())
    attacked(naked)
    XCTAssertEqual(canary.asked, [])
    XCTAssertFalse(naked.ran)
  }

  func testAloneTheSandboxOfThePolicy() {
    let naked = Naked(headers: ["Content-Security-Policy": "sandbox"], in: window)
    naked.load(hostile())
    attacked(naked)
    XCTAssertFalse(naked.ran)
  }

  func testAloneJavaScriptOff() {
    let naked = Naked(in: window) { $0.defaultWebpagePreferences.allowsContentJavaScript = false }
    naked.load(hostile())
    attacked(naked)
    XCTAssertFalse(naked.ran)
  }

  func testAloneTheRulesOfTheNetwork() throws {
    let ready = expectation(description: "rules")
    var rules: WKContentRuleList?
    NetworkRules.get {
      rules = $0
      ready.fulfill()
    }
    wait(for: [ready], timeout: 10)
    let made = try XCTUnwrap(rules)
    let naked = Naked(in: window) { $0.userContentController.add(made) }
    // They let only the app's scheme through, and "naked" is not it: the document is given whole.
    naked.web.loadHTMLString(hostile(), baseURL: URL(string: "http://message.invalid/"))
    until { naked.ran }
    attacked(naked)
    XCTAssertTrue(naked.ran, "it has to be drawn for this to say anything")
    XCTAssertEqual(canary.asked, [])
  }

  // MARK: The reader

  private final class Mail {
    let view: MailWebView
    let pictures: MailPictures
    var links: [String] = []
    var failed: [String] = []
    var height: CGFloat = 0
    var heights: [CGFloat] = []

    init(_ document: String, _ pictures: MailPictures, width: CGFloat = 360, in window: UIWindow) {
      view = MailWebView(frame: CGRect(x: 0, y: 0, width: width, height: 640))
      self.pictures = pictures
      view.onLink = { [weak self] in self?.links.append($0) }
      view.onFail = { [weak self] in self?.failed.append($0) }
      view.onHeight = { [weak self] in
        self?.height = $0
        self?.heights.append($0)
      }
      window.rootViewController?.view.addSubview(view)
      view.setNeedsLayout()
      view.layoutIfNeeded()
      view.show(document, pictures, ground: .white)
    }

    func gone() {
      pictures.close()
      view.close()
      view.removeFromSuperview()
    }
  }

  private func mail(_ document: String, _ pictures: MailPictures? = nil, width: CGFloat = 360) -> Mail {
    let mail = Mail(document, pictures ?? MailPictures(folder: folder, proxy: ""), width: width, in: window)
    until { mail.height > 0 || !mail.failed.isEmpty }
    sleep(0.7)
    return mail
  }

  func testAHostileDocumentAsksForNothing() {
    let mail = mail(hostile("<meta http-equiv=\"refresh\" content=\"0;url=\(canary.url)/refresh\">"))
    sleep(patience)
    XCTAssertEqual(canary.asked, [])
    XCTAssertEqual(mail.view.web!.url, MailWebView.documentAddress)
    XCTAssertNotEqual(mail.view.web!.title, "ran")
    XCTAssertEqual(mail.links, [])
    XCTAssertEqual(mail.failed, [])
    XCTAssertGreaterThan(mail.height, 20)
    let none = expectation(description: "no cookies")
    mail.view.web!.configuration.websiteDataStore.httpCookieStore.getAllCookies {
      XCTAssertEqual($0, [])
      none.fulfill()
    }
    wait(for: [none], timeout: 5)
    mail.gone()
  }

  /// What answers when the policy does not: each address, straight to who answers.
  func testAloneWhoAnswersRefusesEverythingElse() throws {
    let mail = mail("<p>x")
    let desk = try XCTUnwrap(mail.view.web!.configuration.urlSchemeHandler(forURLScheme: MailWebView.scheme))
    for address in [
      "\(canary.url)/x", "file:///etc/hosts", "muu-mail://message.invalid/other", "muu-mail://message.invalid/",
      "muu-mail://image.invalid/x", "muu-mail://image.invalid/", "muu-mail://image.invalid/-1", "muu-mail://image.invalid/1/../2",
      "muu-mail://image.invalid.evil.example/1", "muu-mail://other/",
    ] {
      let task = FakeTask(address)
      desk.webView(mail.view.web!, start: task)
      XCTAssertEqual(task.status, 403, address)
      XCTAssertEqual(task.data, Data(), address)
    }
    mail.gone()
  }

  private final class FakeTask: NSObject, WKURLSchemeTask {
    let request: URLRequest
    var status = 0
    var data = Data()
    init(_ address: String) { request = URLRequest(url: URL(string: address)!) }
    func didReceive(_ response: URLResponse) { status = (response as? HTTPURLResponse)?.statusCode ?? 0 }
    func didReceive(_ data: Data) { self.data.append(data) }
    func didFinish() {}
    func didFailWithError(_ error: Error) { status = -1 }
  }

  func testATapOnALinkComesOutAndIsNotFollowed() {
    let link = "https://example.com/a?b=1&c=2"
    let mail = mail("<p>x")
    let delegate = mail.view.web!.navigationDelegate
    func answer(_ action: FakeStep) -> WKNavigationActionPolicy? {
      var policy: WKNavigationActionPolicy?
      delegate?.webView?(mail.view.web!, decidePolicyFor: action, preferences: WKWebpagePreferences()) { said, preferences in
        policy = said
        XCTAssertFalse(preferences.allowsContentJavaScript)
      }
      return policy
    }
    XCTAssertEqual(answer(FakeStep(link, .linkActivated)), .cancel)
    XCTAssertEqual(mail.links, [link])
    // Nobody touched these: a page that moves by itself, a form, the document again.
    for (address, kind) in [(link, .other), (link, .formSubmitted), (link, .reload), ("muu-mail://message.invalid/", .other)] as [(String, WKNavigationType)] {
      XCTAssertEqual(answer(FakeStep(address, kind)), .cancel, address)
    }
    XCTAssertEqual(mail.links, [link])
    mail.gone()
  }

  /// What WebKit says of a step out of a document, that only a finger can make. It has no frame, as
  /// when a link asks for another window. DemonstrationTest does it with a finger.
  private final class FakeStep: WKNavigationAction {
    private let address: URLRequest
    private let kind: WKNavigationType
    init(_ address: String, _ kind: WKNavigationType) {
      self.address = URLRequest(url: URL(string: address)!)
      self.kind = kind
    }
    override var request: URLRequest { address }
    override var navigationType: WKNavigationType { kind }
    override var targetFrame: WKFrameInfo? { nil }
  }

  func testWithAnyDoorOpenNothingIsShown() {
    let mail = mail("<p>x")
    XCTAssertEqual(mail.failed, [])
    mail.gone()
    let open: [(String, (WKWebViewConfiguration) -> Void)] = [
      ("javascript", { $0.defaultWebpagePreferences.allowsContentJavaScript = true }),
      ("windows", { $0.preferences.javaScriptCanOpenWindowsAutomatically = true }),
      ("scripts", { $0.userContentController.addUserScript(WKUserScript(source: "1", injectionTime: .atDocumentStart, forMainFrameOnly: true)) }),
    ]
    for (name, change) in open {
      let mail = self.mail("<p>x")
      mail.view.openForTests = change
      mail.view.show("<p>y", mail.pictures, ground: .white)
      until(5) { !mail.failed.isEmpty }
      XCTAssertEqual(mail.failed, ["open: [\"\(name)\"]"])
      XCTAssertNil(mail.view.web)
      mail.gone()
    }
  }

  // MARK: Pictures

  private func red(_ side: Int = 40) -> Data {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).pngData {
      UIColor.red.setFill()
      $0.fill(CGRect(x: 0, y: 0, width: side, height: side))
    }
  }

  /// Whether there is red where the picture goes.
  private func isDrawn(_ mail: Mail) -> Bool {
    let taken = expectation(description: "snapshot")
    var isRed = false
    mail.view.web!.takeSnapshot(with: nil) { image, _ in
      if let image = image?.cgImage {
        let scale = CGFloat(image.width) / max(mail.view.web?.bounds.width ?? 1, 1)
        var pixel = [UInt8](repeating: 0, count: 4)
        let context = CGContext(
          data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let at = 20 * scale
        context.draw(image, in: CGRect(x: -at, y: at - CGFloat(image.height), width: CGFloat(image.width), height: CGFloat(image.height)))
        isRed = pixel[0] > 200 && pixel[1] < 60 && pixel[2] < 60
      }
      taken.fulfill()
    }
    wait(for: [taken], timeout: 10)
    return isRed
  }

  private let withPicture =
    "<!doctype html><meta name=\"viewport\" content=\"width=device-width\"><body style=\"margin:0\">"
    + "<img src=\"https://image.invalid/0\" style=\"display:block\" height=40 width=40>"

  private func shown(_ proxy: String, _ place: String, _ answer: Canary.Answer, wanted: Bool = false) -> Bool {
    canary.forget()
    canary.answer { _ in answer }
    let mail = mail(withPicture, MailPictures(folder: folder, proxy: proxy))
    // Later than the document asks for it.
    mail.pictures.put(0, place)
    if wanted { until(10) { isDrawn(mail) } } else { sleep(patience) }
    defer { mail.gone() }
    return isDrawn(mail)
  }

  func testPicturesComeFromTheProxyAndFromNowhereElse() {
    let png = Canary.Answer(status: "200 OK", headers: ["Content-Type: image/png", "Set-Cookie: a=b"], body: red())
    let proxy = "\(canary.url)/jmap/imgproxy?"
    XCTAssertTrue(shown(proxy, "\(proxy)u=1", png, wanted: true), "one of the proxy is drawn, though it came later")
    XCTAssertFalse(shown(proxy, "\(canary.url)/other?u=1", png))
    XCTAssertEqual(canary.asked, [], "one that is anywhere else is not asked for")
    XCTAssertFalse(shown("", "\(proxy)u=1", png))
    XCTAssertEqual(canary.asked, [], "nor any without a proxy")
    let moved = Canary.Answer(status: "302 Found", headers: ["Location: \(canary.url)/elsewhere"])
    XCTAssertFalse(shown(proxy, "\(proxy)u=1", moved))
    XCTAssertFalse(canary.asked.contains("/elsewhere"), "the proxy cannot send it elsewhere")
    let page = Canary.Answer(status: "200 OK", headers: ["Content-Type: text/html"], body: red())
    XCTAssertFalse(shown(proxy, "\(proxy)u=1", page), "nor answer with a page")
  }

  func testAPictureOfTheMessageIsDrawnAndThereIsNoWayOutOfTheFolder() throws {
    try red().write(to: folder.appendingPathComponent("a.png"))
    XCTAssertTrue(shown("", "a.png", Canary.Answer(), wanted: true))
    let outside = folder.deletingLastPathComponent().appendingPathComponent("outside-\(UUID().uuidString).png")
    try red().write(to: outside)
    defer { try? FileManager.default.removeItem(at: outside) }
    try FileManager.default.createSymbolicLink(at: folder.appendingPathComponent("link"), withDestinationURL: outside)
    for path in ["../\(outside.lastPathComponent)", outside.path, "x/../../\(outside.lastPathComponent)", "..", "link", ""] {
      XCTAssertNil(try? handed(MailPictures(folder: folder, proxy: ""), path), path)
    }
  }

  private func handed(_ pictures: MailPictures, _ place: String, as index: Int = 0) throws -> Data {
    let answered = expectation(description: "answered")
    var result: Result<(Data, PictureSize), Error>?
    pictures.put(index, place)
    pictures.open(index) {
      result = $0
      answered.fulfill()
    }
    wait(for: [answered], timeout: 40)
    return try XCTUnwrap(result).get().0
  }

  private func bytes(_ parts: Any...) -> Data {
    var data = Data()
    for part in parts {
      switch part {
      case let text as String: data.append(contentsOf: text.unicodeScalars.map { UInt8($0.value) })
      case let byte as Int: data.append(UInt8(byte))
      case let more as Data: data.append(more)
      default: XCTFail("\(part)")
      }
    }
    return data
  }

  private func big(_ value: Int) -> Data { Data([24, 16, 8, 0].map { UInt8(value >> $0 & 0xFF) }) }
  private func two(_ value: Int) -> Data { Data([UInt8(value & 0xFF), UInt8(value >> 8 & 0xFF)]) }
  private func png(_ width: Int, _ height: Int) -> Data {
    bytes("\u{89}PNG\r\n\u{1a}\n", big(13), "IHDR", big(width), big(height), 8, 6, 0, 0, 0)
  }

  /// Few bytes that ask for a lot of memory, and headers that say one thing and then another.
  func testPicturesAreMeasuredBeforeAnythingDrawsThem() throws {
    XCTAssertEqual(PictureSize.of(red()), PictureSize(type: "image/png", pixels: 1600))
    let photo = try XCTUnwrap(UIImage(data: red())?.jpegData(compressionQuality: 0.8))
    XCTAssertEqual(PictureSize.of(photo), PictureSize(type: "image/jpeg", pixels: 1600))
    let most = PictureSize.most
    XCTAssertGreaterThan(try XCTUnwrap(PictureSize.of(png(32_000, 32_000))).pixels, most)
    XCTAssertGreaterThan(PictureSize.of(png(-1, -1))?.pixels ?? .max, most)
    let gif = bytes(
      "GIF89a", two(10), two(10), 0x80, 0, 0, Data(count: 6), 0x21, 0xF9, 4, Data(count: 4), 0, 0x2C, two(0), two(0), two(60_000), two(60_000))
    XCTAssertGreaterThan(try XCTUnwrap(PictureSize.of(gif)).pixels, most)
    let jpeg = bytes(0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC2, 0, 17, 8, 0xFF, 0xFF, 0xFF, 0xFF)
    XCTAssertGreaterThan(try XCTUnwrap(PictureSize.of(jpeg)).pixels, most)
    let webp = bytes("RIFF", Data(count: 4), "WEBP", "VP8X", two(10), two(0), Data(count: 4), 0xFF, 0xFF, 0x00, 0xFF, 0xFF, 0x00)
    XCTAssertGreaterThan(try XCTUnwrap(PictureSize.of(webp)).pixels, most)
    for odd in [Data(), Data("<html><script>1</script>".utf8), Data("<svg xmlns='x' width='9'/>".utf8), png(9, 9).prefix(18), png(0, 9)] {
      XCTAssertNil(PictureSize.of(odd))
    }
  }

  func testAMessageHasSoMuchToDrawAndNoMore() throws {
    func file(_ data: Data) throws -> String {
      let name = UUID().uuidString
      try data.write(to: folder.appendingPathComponent(name))
      return name
    }
    let pictures = MailPictures(folder: folder, proxy: "")
    let many = try file(png(4000, 4000))
    XCTAssertThrowsError(try handed(pictures, file(png(5500, 5500)), as: 4), "too large to draw")
    for index in 0..<3 { XCTAssertNoThrow(try handed(pictures, many, as: index)) }
    XCTAssertThrowsError(try handed(pictures, many, as: 3), "the fourth of sixteen million")
    XCTAssertNoThrow(try handed(pictures, file(red()), as: 5), "a small one still fits")

    let before = try FileManager.default.contentsOfDirectory(atPath: folder.path).count
    canary.answer { _ in Canary.Answer(status: "200 OK", headers: ["Content-Type: image/png"], body: self.png(30_000, 30_000)) }
    XCTAssertThrowsError(try handed(MailPictures(folder: folder, proxy: canary.url), "\(canary.url)/x"), "the proxy's are measured too")
    canary.answer { _ in Canary.Answer(status: "200 OK", headers: ["Content-Type: image/png"], body: Data(count: 11 << 20)) }
    XCTAssertThrowsError(try handed(MailPictures(folder: folder, proxy: canary.url), "\(canary.url)/x"), "and have a limit of bytes")
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path).count, before, "and leave no file behind")
  }

  func testABusyProxyIsAskedAgain() throws {
    var count = 0
    canary.answer { _ in
      count += 1
      return count < 2 ? Canary.Answer(status: "503 Busy") : Canary.Answer(status: "200 OK", headers: ["Content-Type: image/png"], body: self.red())
    }
    XCTAssertEqual(try handed(MailPictures(folder: folder, proxy: canary.url), "\(canary.url)/x"), red())
  }

  // MARK: Files

  func testEverydayFilesAreOpenedAndPagesAreNot() {
    for ending in ["pdf", "jpg", "jpeg", "PNG", "gif", "webp", "heic", "txt", "csv", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip", "mp3", "mp4", "mov"] {
      XCTAssertTrue(OpenableFiles.isOpened(named: "a.\(ending)"), ending)
    }
    for ending in ["html", "htm", "HTML", "xhtml", "shtml", "svg", "svgz", "mht", "mhtml", "webarchive", "xml", "eml", "cer", "p12", "mobileconfig", "pkpass", "usdz", "ipa", "js", "dat", "nothing", ""] {
      XCTAssertFalse(OpenableFiles.isOpened(named: "a.\(ending)"), ending)
    }
    for name in ["factura", ".png", "", "photo.png.html", "a.pdf "] { XCTAssertFalse(OpenableFiles.isOpened(named: name), name) }
  }

  // MARK: How tall it is

  private func height(_ body: String, width: CGFloat = 360) -> CGFloat {
    let mail = mail(
      "<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width, minimum-scale=0.5\"></head><body style=\"margin:0\">\(body)</body></html>",
      width: width)
    // The last one it says, however long this machine takes to get to it.
    var (last, since) = (mail.height, Date())
    until(20) {
      if mail.height != last { (last, since) = (mail.height, Date()) }
      return Date().timeIntervalSince(since) > 2
    }
    defer { mail.gone() }
    XCTAssertEqual(mail.failed, [], "\(mail.view.web!.scrollView.contentSize) \(mail.view.web!.isLoading)")
    return mail.height
  }

  func testItIsAsTallAsItsDocument() {
    let narrow = 360
    XCTAssertEqual(height("<div style=\"height:50px\">x</div>"), 50, accuracy: 2)
    XCTAssertEqual(height("<div style=\"height:3000px\">x</div>"), 3000, accuracy: 10)
    XCTAssertEqual(height("<div style=\"height:400px;width:\(narrow * 4 / 3)px;background:#eee\">x</div>"), 300, accuracy: 20, "something wider shrinks to fit")
    XCTAssertEqual(height("<div style=\"height:400px;width:\(narrow * 5)px;background:#eee\">x</div>"), 200, accuracy: 15, "much wider, to half, and scrolls")
    XCTAssertLessThan(height("<div style=\"height:100vh;padding-bottom:20px\">x</div>"), 1000, "one as tall as its window ends")
    XCTAssertEqual(height("<div style=\"height:90000px\">x</div>"), MailWebView.mostHeight, "and none has no end")
  }

  /// What is under a message moves with it: one that has something never says that it has nothing.
  func testOnlyAMessageWithNothingInItSaysThatItHasNoHeight() {
    let full = mail("<!doctype html><meta name=\"viewport\" content=\"width=device-width\"><body style=\"margin:0\"><div style=\"height:70px\">x</div>")
    sleep(6)
    XCTAssertEqual(full.height, 70, accuracy: 2)
    XCTAssertFalse(full.heights.contains { $0 <= 1 }, "\(full.heights)")
    full.gone()
    let empty = mail("<!doctype html><meta name=\"viewport\" content=\"width=device-width\"><body style=\"margin:0\">")
    // It does say how little it is, or the message would keep the room it was given.
    XCTAssertEqual(empty.heights.count, 1)
    XCTAssertLessThan(empty.height, 12)
    empty.gone()
  }

  func testAnotherDocumentCanBeShorter() {
    let page = { (height: Int) in "<!doctype html><meta name=\"viewport\" content=\"width=device-width\"><body style=\"margin:0\"><div style=\"height:\(height)px\">x</div>" }
    let mail = mail(page(900))
    XCTAssertEqual(mail.height, 900, accuracy: 2)
    mail.view.show(page(80), mail.pictures, ground: .black)
    // For an instant WebKit has the new one without what it says.
    until(10) { abs(mail.height - 80) < 2 }
    XCTAssertEqual(mail.height, 80, accuracy: 2)
    mail.gone()
  }

  // MARK: The renderer

  func testARendererThatDiesDoesNotTakeTheAppWithIt() {
    let kill = Selector(("_killWebContentProcess"))
    let mail = mail("<!doctype html><meta name=\"viewport\" content=\"width=device-width\"><body style=\"margin:0\"><div style=\"height:70px\">x</div>")
    guard mail.view.web!.responds(to: kill) else { return XCTFail("nothing kills it here") }
    mail.height = 0
    mail.view.web!.perform(kill)
    until(10) { mail.height > 60 }
    XCTAssertEqual(mail.height, 70, accuracy: 2, "iOS took it: the message comes back")
    XCTAssertEqual(mail.failed, [])
    mail.view.web!.perform(kill)
    until(10) { !mail.failed.isEmpty }
    XCTAssertEqual(mail.failed, ["renderer"])
    mail.gone()
  }
}
