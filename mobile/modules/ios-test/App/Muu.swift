import XCTest

/// The app itself, as `npm run prebuild` and Xcode made it, already installed in the simulator.
/// What it is asked to do is done as a person does: what is not on the screen does not count.
class MuuTest: XCTestCase {
  var bundle: String { "com.example.muu" }
  private(set) lazy var app = XCUIApplication(bundleIdentifier: bundle)
  let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

  override func setUp() {
    continueAfterFailure = false
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
  }

  override func tearDown() {
    picture("end")
  }

  /// Something with these words, whatever it is: React Native decides which kind of element a view is.
  func find(_ words: String, in place: XCUIElement? = nil) -> XCUIElement {
    (place ?? app).descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", words)).firstMatch
  }

  @discardableResult
  func wait(_ words: String, _ seconds: TimeInterval = 20, in place: XCUIElement? = nil, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    let element = find(words, in: place)
    if !element.waitForExistence(timeout: seconds) {
      XCTFail("“\(words)” is not on the screen:\n\((place ?? app).debugDescription)", file: file, line: line)
    }
    return element
  }

  /// In its middle, although something that VoiceOver does not see is over it.
  func tap(_ element: XCUIElement) { element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }

  /// Until it is on the screen, where a finger can reach it.
  func scrollTo(_ words: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    let element = find(words)
    for _ in 0..<8 where !element.exists || !element.isHittable {
      app.swipeUp(velocity: .slow)
      // A tap on a list that moves only stops it.
      sleep(2)
    }
    XCTAssertTrue(element.exists, "“\(words)” is nowhere:\n\(app.debugDescription)", file: file, line: line)
    return element
  }

  /// Letter by letter, as a person does. In a field of React Native a robot is faster than the answer
  /// of JavaScript to each letter, and some end up out of their place.
  func write(_ text: String, in field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
    field.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), file: file, line: line)
    sleep(1)
    for letter in text {
      // stalls.py looks at the app if this does not come back.
      tell("letter/\(bundle.hasSuffix("host") ? "Host" : "Muu")")
      field.typeText(String(letter))
      tell("done")
      usleep(100_000)
    }
    XCTAssertEqual(field.value as? String, text, file: file, line: line)
  }

  /// Without an answer, as when nobody started stalls.py, nothing is lost.
  private func tell(_ what: String) {
    let isOver = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: URL(string: "http://localhost:8098/\(what)")!) { _, _, _ in isOver.signal() }.resume()
    _ = isOver.wait(timeout: .now() + 2)
  }

  func picture(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  /// On the page of a server with invented mail, that this same machine runs (tools/kept-check, tools/push-check).
  func signIn() {
    let address = app.textFields.firstMatch
    XCTAssertTrue(address.waitForExistence(timeout: 60))
    write("ana@example.com", in: address)
    tap(wait("Continue"))
    // On a machine with too much to do its own server answers late, and the app says that it does not answer.
    for _ in 0..<4 where !find("Open the page").waitForExistence(timeout: 30) {
      if find("Try again").exists { tap(find("Try again")) }
    }
    if !find("Open the page").exists {
      // Whether it is the server, or the way of the app to it.
      let server = (try? String(contentsOf: URL(string: "http://localhost:8099/.well-known/oauth-protected-resource")!, encoding: .utf8))?.prefix(80)
      XCTFail("the app says that the server does not answer, and to this test it says: \(server ?? "nothing")")
    }
    tap(wait("Open the page", 30))
    // The system's sheet is another app, that this one cannot see into.
    let sheet = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")
    let enter = sheet.links["Entrar"]
    XCTAssertTrue(enter.waitForExistence(timeout: 40), "the page did not open")
    picture("sign-in")
    // While the sheet comes up, or is still loading, a touch goes nowhere.
    for _ in 0..<5 where !find("Compose").exists {
      if enter.exists, enter.isHittable { enter.tap() }
      _ = find("Compose").waitForExistence(timeout: 15)
    }
    wait("Compose", 60)
  }

  func openDemonstration() {
    app.launch()
    // A simulator that was just made now and then stays black, with the app drawn at a third of its size for ever.
    if app.windows.firstMatch.waitForExistence(timeout: 60), app.windows.firstMatch.frame.width < 200 {
      sleep(5)
      if app.windows.firstMatch.frame.width < 200 {
        app.terminate()
        app.launch()
      }
    }
    let demo = find("See the demonstration")
    if demo.waitForExistence(timeout: 60) { tap(demo) }
    wait("Compose")
  }
}
