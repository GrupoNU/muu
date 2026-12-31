import XCTest

final class DemonstrationTest: MuuTest {
  func testItStartsAndShowsTheInventedMail() {
    app.launch()
    wait("See the demonstration", 60).tap()
    wait("Compose")
    picture("list")
  }
}
