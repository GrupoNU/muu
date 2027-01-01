import Foundation
import UserNotifications

/// What iOS runs when a notice arrives, with the app closed or not: a program apart, with half a minute
/// and some 24 MB. It opens the notice with the keys of its subscription and says who and what. Without
/// a network, a database or a word in a log (docs/specs/L2-push.md §6.11).
///
/// Whatever fails, what is said is "New mail" and nothing else. If even this does not run, iOS says it
/// with the words that the relay named, that the app has.
final class NotificationService: UNNotificationServiceExtension {
  private let lock = NSLock()
  private var handler: ((UNNotificationContent) -> Void)?
  /// For the tests: the group of the app is not theirs.
  var phone: () -> PushPhone? = { PushPhone.here(isApp: false) }
  var screen: () -> Screen = { SystemScreen() }

  override func didReceive(_ request: UNNotificationRequest, withContentHandler handler: @escaping (UNNotificationContent) -> Void) {
    lock.withLock { self.handler = handler }
    let payload = request.content.userInfo["muu"]
    // Not on the thread that says that the time is over.
    DispatchQueue.global(qos: .userInitiated).async { [self] in
      guard let phone = self.phone() else { return say(Self.unknown()) }
      do {
        // Said inside the turn: after it, somebody may take the account away.
        try phone.turn.take { say(Arrived.take(payload, phone, self.screen())) }
      } catch { say(Self.unknown()) }
    }
  }

  override func serviceExtensionTimeWillExpire() { say(Self.unknown()) }

  private static func unknown() -> UNNotificationContent {
    let content = UNMutableNotificationContent()
    content.title = Say.new.text
    content.sound = .default
    content.categoryIdentifier = Notices.general
    content.userInfo = About(what: .neutral).info
    return content
  }

  /// Once: whoever comes later says nothing.
  private func say(_ content: UNNotificationContent) {
    let handler = lock.withLock { () -> ((UNNotificationContent) -> Void)? in
      defer { self.handler = nil }
      return self.handler
    }
    handler?(content)
  }
}
