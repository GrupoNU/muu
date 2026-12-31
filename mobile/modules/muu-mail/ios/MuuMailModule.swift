import ExpoModulesCore
import Foundation

/// The parts of the reader no JavaScript should do: a web view with nothing in it, and files.
public final class MuuMailModule: Module {
  /// A queue of its own: one at a time, and nobody else's waits for these.
  private let queue = DispatchQueue(label: "muu.mail", qos: .userInitiated)

  public func definition() -> ModuleDefinition {
    Name("MuuMail")

    AsyncFunction("write") { (path: String, bytes: Data, append: Bool) in
      try MailFiles.clear().write(path, bytes, append: append)
    }.runOnQueue(queue)
    AsyncFunction("use") { (path: String) -> Double in Double(try MailFiles.clear().use(path)) }.runOnQueue(queue)
    AsyncFunction("move") { (from: String, to: String) in try MailFiles.clear().move(from, to) }.runOnQueue(queue)
    AsyncFunction("release") { (path: String) in try MailFiles.clear().release(path) }.runOnQueue(queue)
    AsyncFunction("erase") { (path: String) -> Bool in try MailFiles.clear().erase(path) }.runOnQueue(queue)
    AsyncFunction("names") { () -> [String] in try MailFiles.clear().names() }.runOnQueue(queue)
    AsyncFunction("clean") { (olderThanMs: Double) in try MailFiles.clear().clean(olderThan: olderThanMs / 1000) }.runOnQueue(queue)

    // What the sender calls it is for Android: here only the name counts.
    AsyncFunction("open") { (path: String, _: String) in
      try MailFiles.open(path)
    }.runOnQueue(.main)
    AsyncFunction("share") { (path: String, type: String) in
      try MailFiles.share(path, type)
    }.runOnQueue(.main)

    View(MailView.self) {
      Events("onHeight", "onLink", "onFail")
      Prop("document") { (view: MailView, value: String) in view.document = value }
      Prop("proxy") { (view: MailView, value: String) in view.proxy = value }
      Prop("images") { (view: MailView, value: [String: String]) in view.places = value }
      Prop("ground") { (view: MailView, value: UIColor) in view.ground = value }
      OnViewDidUpdateProps { (view: MailView) in view.update() }
    }
  }
}
