import XCTest

/// With the simulator in its dark look, that `simctl ui` puts before.
final class DarkTest: MuuTest {
  func testAMessageAndTheFieldAreDark() {
    openDemonstration()
    picture("dark-list")
    tap(scrollTo("Cinco casas con patio"))
    XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 30))
    sleep(3)
    picture("dark-design")
    app.terminate()
    openDemonstration()
    tap(wait("Compose"))
    let body = app.textViews["Write your message"]
    XCTAssertTrue(body.waitForExistence(timeout: 10))
    body.tap()
    body.typeText("Dear Luis")
    picture("dark-writing")
  }
}
