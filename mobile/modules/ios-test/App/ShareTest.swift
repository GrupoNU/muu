import XCTest

/// From another app, with the system's own share sheet, to a message that is being written.
final class ShareTest: MuuTest {
  private func ask(_ path: String) throws -> String {
    try String(contentsOf: XCTUnwrap(URL(string: "http://localhost:8099/check/\(path)")), encoding: .utf8)
  }

  private func share() {
    let other = XCUIApplication(bundleIdentifier: "com.example.muu.tests.host")
    other.launchArguments = ["-share", "-AppleLanguages", "(en)"]
    other.launch()
    other.buttons["Share this"].tap()
    // The row of apps. Those that do not fit are behind "More".
    let muu = other.descendants(matching: .any).matching(NSPredicate(format: "label == 'Muu' AND (elementType == %d OR elementType == %d)", XCUIElement.ElementType.cell.rawValue, XCUIElement.ElementType.button.rawValue)).firstMatch
    if !muu.waitForExistence(timeout: 20) {
      let row = other.collectionViews.firstMatch
      row.swipeLeft()
      row.swipeLeft()
    }
    XCTAssertTrue(muu.waitForExistence(timeout: 20), other.debugDescription)
    picture("sheet")
    muu.tap()
    // Another program draws it, over the other app.
    let said = other.staticTexts["It is in Muu"]
    XCTAssertTrue(said.waitForExistence(timeout: 30), other.debugDescription)
    picture("taken")
    other.buttons["Done"].tap()
    XCTAssertTrue(other.buttons["Share this"].waitForExistence(timeout: 20))
  }

  func test1WhatWasSharedIsADraftWithItsFiles() throws {
    _ = try ask("asked")
    app.launch()
    signIn()
    app.terminate()
    share()
    app.launch()
    XCTAssertTrue(app.textFields["Subject"].waitForExistence(timeout: 60), app.debugDescription)
    let body = try XCTUnwrap(app.textViews["Write your message"].value as? String)
    XCTAssertTrue(body.contains("Lo de la huerta"), body)
    XCTAssertTrue(body.contains("https://example.com/huerta"), body)
    wait("Zanahorias.txt")
    wait("Huerta.png")
    wait("Another app or a link began it")
    picture("draft")
    XCTAssertFalse(try ask("did").contains("huerta"), "nobody sent it")
  }

  func test2WithTheAppOpenBehindItToo() throws {
    app.launch()
    wait("Compose", 60)
    XCUIDevice.shared.press(.home)
    share()
    app.activate()
    XCTAssertTrue(app.textFields["Subject"].waitForExistence(timeout: 60), app.debugDescription)
    wait("Zanahorias.txt")
  }
}
