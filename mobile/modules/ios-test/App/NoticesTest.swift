import XCTest

/// With `tools/push-check`, a Muu with invented mail that sends notices, and `xcrun simctl push` in the
/// place of Apple. In this order. What no simulator of CI gets is tried in `NoticesTests`: the extension, and
/// the silent ones.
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

  /// With the app in front, that does what the extension did not, with the same code. It is over the app for
  /// some seconds.
  private func arrive(_ from: String, _ subject: String) throws -> XCUIElement {
    app.activate()
    wait("Compose", 60)
    sleep(3)
    try ask("arrive?from=\(from)&subject=\(subject.replacingOccurrences(of: " ", with: "%20"))")
    let one = notice(subject)
    XCTAssertTrue(one.waitForExistence(timeout: 60), springboard.debugDescription)
    return one
  }

  func test3ANoticeSaysWhoAndWhatAndItsButtonDoesIt() throws {
    let one = try arrive("Luis", "Factura de enero")
    XCTAssertTrue(one.label.contains("Luis"), one.label)
    XCTAssertFalse(one.label.contains("no tiene que verse"), one.label)
    one.press(forDuration: 1.5)
    let archive = springboard.buttons["Archive"]
    XCTAssertTrue(archive.waitForExistence(timeout: 15), springboard.debugDescription)
    XCTAssertTrue(springboard.buttons["Reply"].exists)
    XCTAssertTrue(springboard.buttons["Mark as read"].exists)
    picture("buttons")
    archive.tap()
    try waitFor("Factura de enero", in: "did", 90)
  }

  /// The button starts the app, that was closed meanwhile, and nobody sees it.
  func test5AButtonDoesItWithTheAppClosed() throws {
    let one = try arrive("Pablo", "Medidas del patio")
    app.terminate()
    // iOS takes it away after some seconds, and then there is nothing to touch.
    guard one.exists else { throw XCTSkip("the notice left before the app was closed") }
    one.press(forDuration: 1)
    let archive = springboard.buttons["Archive"]
    guard archive.waitForExistence(timeout: 10) else { throw XCTSkip("the notice left before it was touched") }
    XCTAssertEqual(app.state, .notRunning)
    archive.tap()
    try waitFor("Medidas del patio", in: "did", 90)
    XCTAssertNotEqual(app.state, .runningForeground)
    picture("done")
  }

  func test4ATapOpensItsMessage() throws {
    try arrive("Nora", "Turno del martes").tap()
    wait("Reply", 60)
    wait("Turno del martes")
    picture("opened")
  }
}
