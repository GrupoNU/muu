import XCTest

/// With the invented mail that the app brings, without a server.
final class DemonstrationTest: MuuTest {
  func testItStartsAndShowsTheInventedMail() {
    openDemonstration()
    wait("Planos de la casa Rivas")
    picture("list")
  }

  /// The newsletter: its design, its picture, and a link that says where it goes before it opens.
  func testAMessageIsShownWithItsDesign() {
    openDemonstration()
    tap(scrollTo("Cinco casas con patio"))
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.waitForExistence(timeout: 30), "drawn by the web view, and not as text")
    wait("todo pasa alrededor del patio", in: page)
    XCTAssertFalse(find("its design could not be shown").exists)
    sleep(3)
    picture("design")
    page.pinch(withScale: 2, velocity: 2)
    sleep(1)
    picture("enlarged")
  }

  /// With a finger: the web view goes nowhere, and the app is the one that opens it.
  func testALinkOpensInAnotherApp() {
    openDemonstration()
    tap(scrollTo("Cinco casas con patio"))
    let link = app.webViews.links.firstMatch
    XCTAssertTrue(link.waitForExistence(timeout: 30), app.debugDescription)
    sleep(2)
    link.tap()
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 30), app.debugDescription)
    app.activate()
    XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20))
  }

  func testASearchFindsAndHasItsFilters() {
    openDemonstration()
    tap(wait("Search in mail"))
    wait("Unread")
    write("contrato", in: app.textFields.firstMatch)
    app.textFields.firstMatch.typeText("\n")
    wait("Contrato firmado")
    picture("search")
  }

  func testAnAttachedPageOpensInTheSystemsViewer() {
    openDemonstration()
    tap(scrollTo("Contrato firmado"))
    tap(wait("contrato-firmado.pdf"))
    // The first time in a phone that was just made it takes long.
    XCTAssertTrue(app.navigationBars.matching(NSPredicate(format: "identifier CONTAINS 'contrato-firmado'")).firstMatch.waitForExistence(timeout: 60), app.debugDescription)
    sleep(5)
    picture("viewer")
  }

  func testAMessageIsWrittenWithStyles() {
    openDemonstration()
    tap(wait("Compose"))
    let subject = app.textFields["Subject"].exists ? app.textFields["Subject"] : wait("Subject")
    write("From an iPhone", in: subject)
    let body = app.textViews["Write your message"]
    XCTAssertTrue(body.waitForExistence(timeout: 10), app.debugDescription)
    body.tap()
    body.typeText("Dear Luis, ")
    tap(wait("Bold"))
    body.typeText("see you on Friday.\n")
    tap(wait("Bold"))
    tap(wait("Bulleted list"))
    body.typeText("eggs\nmilk")
    XCTAssertEqual(body.value as? String, "Dear Luis, see you on Friday.\n\u{2022} eggs\n\u{2022} milk")
    picture("writing")
    for _ in 0..<14 { body.typeText("\nmore") }
    sleep(1)
    picture("writing-long")
  }

  func testAMomentIsChosenInTheSystemsCalendar() {
    openDemonstration()
    tap(wait("Compose"))
    tap(wait("More actions"))
    tap(wait("Schedule send"))
    tap(wait("Pick date & time"))
    XCTAssertTrue(app.datePickers.firstMatch.waitForExistence(timeout: 10), app.debugDescription)
    picture("moment")
    app.navigationBars.buttons["Cancel"].tap()
    XCTAssertTrue(app.datePickers.firstMatch.waitForNonExistence(timeout: 10))
  }

  func testAPhotoIsChosenWithoutAskingForPermission() {
    openDemonstration()
    tap(wait("Compose"))
    tap(wait("Attach a file"))
    picture("attach")
    tap(wait("Photos"))
    sleep(4)
    picture("picker")
    let photo = app.images.matching(NSPredicate(format: "label BEGINSWITH 'Photo'")).firstMatch
    XCTAssertTrue(photo.waitForExistence(timeout: 30), app.debugDescription)
    XCTAssertFalse(springboard.alerts.firstMatch.exists)
    XCTAssertFalse(app.keyboards.firstMatch.exists, "the keyboard stayed over the photos")
    tap(photo)
    picture("photos")
    app.buttons["Add"].tap()
    wait(".heic", 30)
    picture("attached")
  }
}
