import BackgroundTasks
import Foundation

/// Asks iOS to run the app for a moment, when it wants to. It is the app's own task, that only the app
/// does (ios/app/Work.swift), and the extension may ask for it too. No promise: it may be hours, and never
/// for an app that the person closed.
enum Later {
  /// As tools/withExtensions.js writes it.
  static let name = Bundle.main.object(forInfoDictionaryKey: "MuuLater") as? String

  static func ask() {
    guard let name else { return }
    let request = BGAppRefreshTaskRequest(identifier: name)
    request.earliestBeginDate = Date(timeIntervalSinceNow: 60)
    // A simulator has none of this.
    try? BGTaskScheduler.shared.submit(request)
  }

  static func cancel() {
    if let name { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: name) }
  }
}
