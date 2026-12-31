import ExpoModulesCore
import MuuDevice
import QuickLook
import UIKit

/// What a message brought and somebody asked to see: one folder for each sign-in, inside the
/// app's own caches, that no backup takes and that iOS may also empty when it needs to.
enum MailFiles {
  static func clear() throws -> ClearFiles {
    let caches = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let folder = caches.appendingPathComponent("mail", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return ClearFiles(folder)
  }

  /// In the system's own viewer, that draws in a process of its own.
  static func open(_ path: String, _ declared: String) throws {
    let clear = try clear()
    let ending = try clear.at(path).pathExtension
    // Before it is lent: what is not opened has no reason to stay.
    guard OpenableFiles.isOpened(ending, OpenableFiles.type(ending: ending, declared: declared)) else {
      throw Exception(name: "OnlyShared", description: "This kind of file is shared, and not opened", code: "ERR_ONLY_SHARED")
    }
    let file = try clear.lend(path)
    guard QLPreviewController.canPreview(file as NSURL) else {
      throw Exception(name: "NoApp", description: "Nothing on this phone opens this file", code: "ERR_NO_APP")
    }
    let viewer = FileViewer(file)
    viewer.modalPresentationStyle = .fullScreen
    TopScreen.present(viewer)
  }

  static func share(_ path: String, _ declared: String) throws {
    TopScreen.present(UIActivityViewController(activityItems: [try clear().lend(path)], applicationActivities: nil))
  }
}

/// One file, as it is: nobody changes here what a message brought.
private final class FileViewer: QLPreviewController, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
  private let file: URL

  init(_ file: URL) {
    self.file = file
    super.init(nibName: nil, bundle: nil)
    dataSource = self
    delegate = self
  }

  required init?(coder: NSCoder) { nil }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { file as NSURL }
  func previewController(_ controller: QLPreviewController, editingModeFor item: QLPreviewItem) -> QLPreviewItemEditingMode { .disabled }
}

/// What the last process left in clear goes as this one starts, whatever starts it and before
/// any JavaScript.
public final class MailStart: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication, willFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    try? MailFiles.clear().clean(olderThan: 0)
    return true
  }
}
