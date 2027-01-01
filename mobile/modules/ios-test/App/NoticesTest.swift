import XCTest

/// With `tools/push-check`, a Muu with invented mail that sends notices, and `xcrun simctl push` in the
/// place of Apple. What is on the screen was written by the extension, with the app closed. In this order.
final class NoticesTest: MuuTest {
  private func ask(_ path: String) throws {
    let done = expectation(description: path)
    var said: String?
    URLSession.shared.dataTask(with: URL(string: "http://localhost:8099/check/\(path)")!) { data, _, _ in
      said = data.map { String(decoding: $0, as: UTF8.self) }
      done.fulfill()
    }.resume()
    wait(for: [done], timeout: 20)
    answer = try XCTUnwrap(said, "tools/push-check is not there")
  }
  private var answer = ""

  /// Until the server says it.
  private func waitFor(_ words: String, in path: String, _ seconds: Int = 60, file: StaticString = #filePath, line: UInt = #line) throws {
    for _ in 0..<seconds {
      try ask(path)
      if answer.contains(words) { return }
      sleep(1)
    }
    XCTFail("the server never had “\(words)”:\n\(answer)", file: file, line: line)
  }

  /// A notice, as VoiceOver reads it.
  private func notice(_ words: String) -> XCUIElement {
    springboard.descendants(matching: .any).matching(NSPredicate(format: "identifier CONTAINS 'NotificationShortLookView' AND label CONTAINS %@", words)).firstMatch
  }

  private func openTheListOfNotices() {
    let top = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.001))
    top.press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.9)))
    sleep(2)
  }

  func test1TheServerProvesThatItReachesThisPhone() throws {
    try ask("told")
    app.launch()
    signIn()
    wait("Presupuesto 0")
    tap(wait("Turn on", 30))
    let allow = springboard.buttons["Allow"]
    XCTAssertTrue(allow.waitForExistence(timeout: 30), "the system does not ask")
    allow.tap()
    // The proof came inside a notice, and the app gave it back.
    try waitFor("\"active\"", in: "told")
    XCTAssertTrue(answer.contains("apns-sandbox"), answer)
    XCTAssertFalse(notice("Notifications").exists, "nobody has to see it")
    picture("on")
  }

  func test2TheNoticeSaysWhoAndWhatWithTheAppClosed() throws {
    app.terminate()
    try ask("arrive?from=Bea%20Duarte&subject=Plano%20corregido")
    let one = notice("Plano corregido")
    XCTAssertTrue(one.waitForExistence(timeout: 30), springboard.debugDescription)
    picture("notice")
    XCTAssertTrue(one.label.contains("Bea Duarte"), one.label)
    XCTAssertFalse(one.label.contains("no tiene que verse"), one.label)
    XCTAssertEqual(app.state, .notRunning, "nobody started the app")
  }

  func test3WhatNobodyCanOpenSaysThatThereIsMailAndNoMore() throws {
    try ask("stranger")
    let one = notice("New mail")
    XCTAssertTrue(one.waitForExistence(timeout: 30), springboard.debugDescription)
    // With the words of the extension, and not with those that iOS has for when it does not answer.
    XCTAssertFalse(one.label.contains("Open the app"), one.label)
    picture("stranger")
  }

  /// The app is not running: the button starts it, and nobody sees it.
  func test4AButtonDoesItWithTheAppClosed() throws {
    app.terminate()
    try ask("arrive?from=Luis%20Prado&subject=Factura%20de%20enero")
    let one = notice("Factura de enero")
    XCTAssertTrue(one.waitForExistence(timeout: 30), springboard.debugDescription)
    one.press(forDuration: 1.5)
    let archive = springboard.buttons["Archive"]
    XCTAssertTrue(archive.waitForExistence(timeout: 15), springboard.debugDescription)
    XCTAssertTrue(springboard.buttons["Reply"].exists)
    picture("buttons")
    archive.tap()
    try waitFor("Factura de enero", in: "did", 90)
    XCTAssertNotEqual(app.state, .runningForeground)
  }

  func test5ATapOpensItsMessage() throws {
    app.terminate()
    try ask("arrive?from=Nora&subject=Turno%20del%20martes")
    let one = notice("Turno del martes")
    XCTAssertTrue(one.waitForExistence(timeout: 30), springboard.debugDescription)
    one.tap()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
    wait("Reply", 60)
    wait("Turno del martes")
    picture("opened")
  }

  /// Silent, for the app itself: what was read somewhere else leaves the screen.
  func test6WhatWasReadElsewhereGoes() throws {
    XCUIDevice.shared.press(.home)
    try ask("arrive?from=Marta&subject=Reunion%20del%20lunes")
    XCTAssertTrue(notice("Reunion del lunes").waitForExistence(timeout: 30), springboard.debugDescription)
    sleep(8)
    try ask("read?n=1")
    sleep(5)
    openTheListOfNotices()
    picture("read-elsewhere")
    XCTAssertFalse(notice("Reunion del lunes").exists, springboard.debugDescription)
  }
}
