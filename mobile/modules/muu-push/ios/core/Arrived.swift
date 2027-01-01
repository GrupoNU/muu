import Foundation
import UserNotifications

/// What a notice that iOS shows whatever we do will say.
final class Arrived: Host {
  private let phone: PushPhone
  private let notices: Notices
  private var content: UNMutableNotificationContent?

  private init(_ phone: PushPhone, _ notices: Notices) {
    self.phone = phone
    self.notices = notices
  }

  /// Call it with the turn of the phone.
  static func take(_ payload: Any?, _ phone: PushPhone, _ screen: Screen) -> UNNotificationContent {
    let notices = phone.notices(screen)
    let arrived = Arrived(phone, notices)
    let verdict = Taking(subscriptions: phone.subscriptions, host: arrived, clock: now)
      .take(payload, isVisible: true, renewAt: phone.settings.renewAt ?? .max)
    let content: UNMutableNotificationContent
    if let said = arrived.content {
      content = said
    } else if case .verify = verdict {
      content = notices.ready()
    } else {
      // One that was shown already, and that iOS does not let us leave out: without a sound, and with nothing of it.
      content = notices.quiet(notices.neutral())
    }
    if let number = phone.number() { content.badge = NSNumber(value: number) }
    return content
  }

  func show(_ verdict: Verdict) throws {
    switch verdict {
    case .mail(let of, let account, let mail):
      // One that says nothing of any mail, and was sent to be shown all the same, is "New mail".
      content = try notices.mail(Place(signIn: of.signIn, info: account), mail)
    case .sendFailed(let of, let account, _): content = notices.sendFailed(Place(signIn: of.signIn, info: account))
    case .deviceAdded(let of, let account, _): content = notices.deviceAdded(Place(signIn: of.signIn, info: account))
    case .revoked(let of, _): content = notices.revoked(of)
    case .picture(let of, let account, let picture): try notices.keepOnly(Place(signIn: of.signIn, info: account), picture)
    default: return
    }
  }

  func neutral() throws { content = notices.neutral() }
  func later() throws { Later.ask() }
}
