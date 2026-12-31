import XCTest

/// The same steps as writing a message, on two fields of the system with nothing of ours around them
/// (Host/TwoFields.swift). When this fails too, the fault is not of the app.
final class ControlTest: MuuTest {
  override var bundle: String { "com.example.muu.tests.host" }

  func testTheSystemsOwnFieldsTakeATapAndWords() {
    app.launchArguments += ["-twoFields"]
    app.launch()
    tap(wait("Compose", 60))
    write("From an iPhone", in: app.textFields["Subject"])
  }
}
