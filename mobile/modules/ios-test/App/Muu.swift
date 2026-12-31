import XCTest

/// The app itself, as `npm run prebuild` and Xcode made it, already installed in the simulator.
/// What it is asked to do is done as a person does: what is not on the screen does not count.
class MuuTest: XCTestCase {
  static let id = ProcessInfo.processInfo.environment["MUU_APP_ID"] ?? "com.example.muu"
  let app = XCUIApplication(bundleIdentifier: id)

  override func setUp() {
    continueAfterFailure = false
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
  }

  /// Something with these words, whatever it is: React Native decides which kind of element a view is.
  func find(_ words: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", words)).firstMatch
  }

  @discardableResult
  func wait(_ words: String, _ seconds: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    let element = find(words)
    if !element.waitForExistence(timeout: seconds) {
      picture("missing")
      XCTFail("“\(words)” is not on the screen:\n\(app.debugDescription)", file: file, line: line)
    }
    return element
  }

  func picture(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }
}
