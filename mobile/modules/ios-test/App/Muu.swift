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
      field.typeText(String(letter))
      usleep(100_000)
    }
    XCTAssertEqual(field.value as? String, text, file: file, line: line)
  }

  func picture(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  func openDemonstration() {
    app.launch()
    let demo = find("See the demonstration")
    if demo.waitForExistence(timeout: 60) { tap(demo) }
    wait("Compose")
  }
}
