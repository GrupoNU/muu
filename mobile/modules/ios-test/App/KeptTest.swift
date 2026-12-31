import XCTest

/// With `tools/kept-check`, a Muu with invented mail that runs on the same machine: a real sign-in, on
/// the system's own sheet, and the mail that stays on the phone. One after the other, in this order.
final class KeptTest: MuuTest {
  private func ask(_ path: String, _ method: String = "GET") throws -> String {
    var request = URLRequest(url: URL(string: "http://localhost:8099/check/\(path)")!)
    request.httpMethod = method
    let done = expectation(description: path)
    var said: String?
    URLSession.shared.dataTask(with: request) { data, _, _ in
      said = data.map { String(decoding: $0, as: UTF8.self) }
      done.fulfill()
    }.resume()
    wait(for: [done], timeout: 20)
    return try XCTUnwrap(said, "tools/kept-check is not there")
  }

  /// In the system's viewer, that draws it from the copy in clear.
  private func openTheFile(_ name: String, from list: Bool = true) {
    if list { tap(wait("Presupuesto de la obra 0")) }
    tap(scrollTo("plano-0.txt"))
    XCTAssertTrue(app.navigationBars.matching(NSPredicate(format: "identifier CONTAINS 'plano-0'")).firstMatch.waitForExistence(timeout: 60), app.debugDescription)
    sleep(5)
    picture(name)
    app.navigationBars.buttons.matching(NSPredicate(format: "label IN {'Done', 'Close', 'close'}")).firstMatch.tap()
    wait("Reply")
    if list { app.terminate(); app.launch(); wait("Compose", 60) }
  }

  func test1SignsInAndKeepsTheMail() throws {
    _ = try ask("asked")
    app.launch()
    // The demonstration of the other tests is on the phone.
    if find("Compose").waitForExistence(timeout: 20) {
      app.terminate()
      throw XCTSkip("the demonstration is open")
    }
    let address = app.textFields.firstMatch
    XCTAssertTrue(address.waitForExistence(timeout: 60))
    write("ana@example.com", in: address)
    tap(wait("Continue"))
    // On a machine with too much to do its own server answers late, and the app says that it does not answer.
    for _ in 0..<4 where !find("Open the page").waitForExistence(timeout: 30) {
      if find("Try again").exists { tap(find("Try again")) }
    }
    tap(wait("Open the page", 30))
    // The system's sheet is another app, that this one cannot see into.
    let sheet = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")
    let enter = sheet.links["Entrar"]
    XCTAssertTrue(enter.waitForExistence(timeout: 40), "the page did not open")
    picture("sign-in")
    enter.tap()
    wait("Compose", 60)
    wait("Presupuesto de la obra")
    picture("signed-in")
    openTheFile("viewer")
    // The first round brings the lists and the bodies.
    sleep(40)
    picture("kept")
  }

  func test2WithoutAConnectionTheMailIsThere() throws {
    app.launch()
    wait("Compose", 60)
    _ = try ask("end", "POST")
    app.terminate()
    app.launch()
    wait("Compose", 60)
    let message = wait("Presupuesto de la obra")
    picture("offline-list")
    tap(message)
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.waitForExistence(timeout: 30))
    wait("Zanahorias, tomates", 30, in: page)
    sleep(4)
    picture("offline-message")
    // Sealed since it was opened with a connection.
    openTheFile("offline-viewer", from: false)
  }
}
