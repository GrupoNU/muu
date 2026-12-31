import ExpoModulesCore
import MuuDevice
import UIKit

private let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]

/// The parts of writing a message that no JavaScript can do.
public final class MuuWriteModule: Module {
  private let queue = DispatchQueue(label: "muu.write", qos: .userInitiated)
  private let files = WritingFiles(
    root: support.appendingPathComponent("writing", isDirectory: true), mail: support.appendingPathComponent("mail", isDirectory: true),
    keys: SealingKeys(WritingFiles.keys))
  private lazy var pickers = Pickers(files)
  private lazy var uploads = Uploads { [weak self] id, bytes in self?.sendEvent("onUpload", ["id": id, "bytes": Double(bytes)]) }

  public func definition() -> ModuleDefinition {
    Name("MuuWrite")
    Events("onUpload")

    AsyncFunction("seal") { (path: String, text: String) in try said { try self.files.seal(path, text) } }.runOnQueue(queue)
    AsyncFunction("unseal") { (path: String) -> String? in try said { try self.files.unseal(path) } }.runOnQueue(queue)
    AsyncFunction("list") { (path: String) -> [String] in try said { try self.files.list(path) } }.runOnQueue(queue)
    AsyncFunction("erase") { (path: String) -> Bool in try said { try self.files.erase(path) } }.runOnQueue(queue)
    AsyncFunction("move") { (from: String, to: String) in try said { try self.files.move(from, to) } }.runOnQueue(queue)
    AsyncFunction("size") { (path: String) -> Double in try said { Double(try self.files.size(path)) } }.runOnQueue(queue)
    AsyncFunction("search") { (path: String, texts: [String]) -> [Double] in try said { try self.files.search(path, texts) } }.runOnQueue(queue)
    AsyncFunction("read") { (path: String, at: Double, length: Int) -> String in try said { try self.files.read(path, Int(at), length) } }
      .runOnQueue(queue)
    AsyncFunction("write") { (path: String, at: Double, bytes: String) in try said { try self.files.write(path, Int(at), bytes) } }
      .runOnQueue(queue)
    // Large ones take a while, and what somebody writes is stored meanwhile.
    AsyncFunction("copyIn") { (uri: String, path: String, most: Double) -> Double in
      try said { Double(try self.pickers.copyIn(uri, path, most)) }
    }.runOnQueue(.global(qos: .userInitiated))

    AsyncFunction("pickPhotos") { (promise: Promise) in
      self.pickers.pickPhotos { settle(promise, $0.map { $0.map(said) }) }
    }.runOnQueue(.main)
    AsyncFunction("pickFiles") { (promise: Promise) in
      self.pickers.pickFiles { settle(promise, $0.map { $0.map(said) }) }
    }.runOnQueue(.main)
    AsyncFunction("takePhoto") { (path: String, promise: Promise) in
      self.pickers.takePhoto(path) { settle(promise, $0) }
    }.runOnQueue(.main)
    AsyncFunction("pickMoment") { (start: Double, promise: Promise) in
      MomentPicker.pick(Date(timeIntervalSince1970: start / 1000)) { promise.resolve($0.map { $0.timeIntervalSince1970 * 1000 }) }
    }.runOnQueue(.main)

    AsyncFunction("upload") { (id: String, path: String, url: String, headers: [String: String], promise: Promise) in
      let file = try said { try self.files.file(path) }
      self.uploads.start(id, file, url, headers) {
        settle(promise, $0.map { ["status": $0.status, "headers": $0.headers, "body": $0.body] as [String: Any] })
      }
    }.runOnQueue(queue)
    Function("cancelUpload") { (id: String) in self.uploads.cancel(id) }

    View(RichEditor.self) {
      Events("onWrite", "onStyles", "onHeight", "onFocusChange")
      Prop("content") { (view: RichEditor, value: [String: Any]) in view.content = value }
      Prop("placeholder") { (view: RichEditor, value: String) in view.field.placeholder = value }
      Prop("ink") { (view: RichEditor, value: UIColor) in view.field.ink = value }
      Prop("placeholderInk") { (view: RichEditor, value: UIColor) in view.field.hintInk = value }
      Prop("linkInk") { (view: RichEditor, value: UIColor) in view.field.linkInk = value }
      Prop("dark") { (view: RichEditor, value: Bool) in view.field.dark = value }
      Prop("fontSize") { (view: RichEditor, value: Double) in view.field.fontSize = value }
      OnViewDidUpdateProps { (view: RichEditor) in view.update() }
      AsyncFunction("toggle") { (view: RichEditor, style: String, value: String?) in view.field.toggle(style, value) }.runOnQueue(.main)
      AsyncFunction("focus") { (view: RichEditor) in view.field.takeFocus() }.runOnQueue(.main)
    }
  }
}

private func said(_ picked: Picked) -> [String: Any] {
  ["uri": picked.uri, "name": picked.name, "type": picked.type, "size": Double(picked.size)]
}

private func exception(_ failure: WritingFailure) -> Exception { Exception(name: "WritingFailure", description: failure.reason, code: failure.code) }

private func settle<T>(_ promise: Promise, _ result: Result<T, WritingFailure>) {
  switch result {
  case .success(let value): promise.resolve(value)
  case .failure(let failure): promise.reject(exception(failure))
  }
}

/// What went wrong, in words that name no file and nobody.
private func said<T>(_ work: () throws -> T) throws -> T {
  do { return try work() } catch let failure as WritingFailure { throw exception(failure) } catch {
    throw exception(WritingFailure("The phone could not do it (\((error as NSError).code))"))
  }
}

/// What was chosen and never attached goes, and the keys that a former installation left: iOS deletes the files of an app with it, and not what it
/// has in the Keychain. There is nothing left that they could open.
public final class WritingStart: ExpoAppDelegateSubscriber {
  private static let installed = "muu.write.installed"

  public func application(
    _ application: UIApplication, willFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    try? FileManager.default.removeItem(at: Pickers.folder)
    // Only without a folder: a phone that nobody unlocked yet does not say what its settings are.
    guard !UserDefaults.standard.bool(forKey: Self.installed) else { return true }
    if !FileManager.default.fileExists(atPath: support.appendingPathComponent("writing").path) { try? SealingKeys(WritingFiles.keys).deleteAll() }
    UserDefaults.standard.set(true, forKey: Self.installed)
    return true
  }
}
