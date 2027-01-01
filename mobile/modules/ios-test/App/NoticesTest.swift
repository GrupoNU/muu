import XCTest

/// With `tools/push-check`, a Muu with invented mail that sends notices, and `xcrun simctl push` in the
/// place of Apple. In this order. The extension itself is tried in `NoticesTests`: no simulator runs it.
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

  /// What iOS says when the extension does not: here always, as no simulator runs one for a notice of
  /// `simctl`. They are the app's words, in its language, and say nothing of the mail.
  func test2WithoutTheExtensionItSaysThatThereIsMailAndNoMore() throws {
    app.terminate()
    try ask("arrive?from=Bea%20Duarte&subject=Plano%20corregido")
    let one = notice("New mail")
    XCTAssertTrue(one.waitForExistence(timeout: 30), springboard.debugDescription)
    picture("fallback")
    XCTAssertTrue(one.label.contains("Open the app to see it"), one.label)
    XCTAssertFalse(one.label.contains("Plano"), one.label)
  }

  /// With the app in front, that does what the extension did not, with the same code. Without a sound nor a
  /// banner, so it is looked for in the list.
  private func arrive(_ from: String, _ subject: String) throws -> XCUIElement {
    app.activate()
    wait("Compose", 60)
    sleep(3)
    try ask("arrive?from=\(from)&subject=\(subject.replacingOccurrences(of: " ", with: "%20"))")
    sleep(5)
    return findInTheList(subject)
  }

  private func findInTheList(_ subject: String) -> XCUIElement {
    XCUIDevice.shared.press(.home)
    sleep(2)
    let one = notice(subject)
    // The first time in a phone that was just made, the finger is not always taken for what it is.
    for _ in 0..<3 where !one.exists {
      openTheListOfNotices()
      _ = one.waitForExistence(timeout: 5)
    }
    return one
  }

  /// The app is closed: the button starts it, and nobody sees it.
  func test3ANoticeSaysWhoAndWhatAndItsButtonWorksWithTheAppClosed() throws {
    let one = try arrive("Luis", "Factura de enero")
    XCTAssertTrue(one.exists, springboard.debugDescription)
    picture("notice")
    XCTAssertTrue(one.label.contains("Luis"), one.label)
    XCTAssertFalse(one.label.contains("no tiene que verse"), one.label)
    app.terminate()
    let archive = springboard.buttons["Archive"]
    // The list may be a pile at the foot of the screen, and the first touch only spreads it.
    for _ in 0..<3 where !archive.exists {
      one.press(forDuration: 1.5)
      _ = archive.waitForExistence(timeout: 8)
    }
    XCTAssertTrue(archive.exists, springboard.debugDescription)
    XCTAssertTrue(springboard.buttons["Reply"].exists)
    XCTAssertTrue(springboard.buttons["Mark as read"].exists)
    picture("buttons")
    archive.tap()
    try waitFor("Factura de enero", in: "did", 90)
    XCTAssertNotEqual(app.state, .runningForeground)
  }

  func test4ATapOpensItsMessage() throws {
    let one = try arrive("Nora", "Turno del martes")
    XCTAssertTrue(one.exists, springboard.debugDescription)
    app.terminate()
    for _ in 0..<3 where app.state != .runningForeground {
      one.tap()
      _ = app.wait(for: .runningForeground, timeout: 10)
    }
    XCTAssertEqual(app.state, .runningForeground, springboard.debugDescription)
    wait("Reply", 60)
    wait("Turno del martes")
    picture("opened")
  }

  /// Silent, for the app itself: what was read somewhere else leaves the screen.
  func test5WhatWasReadElsewhereGoes() throws {
    XCTAssertTrue(try arrive("Marta", "Reunion del lunes").exists, springboard.debugDescription)
    app.activate()
    sleep(3)
    try ask("read?n=1")
    sleep(5)
    XCTAssertFalse(findInTheList("Reunion del lunes").exists, springboard.debugDescription)
    picture("read-elsewhere")
  }
}
