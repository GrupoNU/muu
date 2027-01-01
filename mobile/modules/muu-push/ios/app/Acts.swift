import CryptoKit
import Foundation
import UserNotifications

/// What the person did from a notice, on its way to the line of the app that does everything.
struct Act: Equatable {
  static let verbs: Set<String> = ["archive", "delete", "read", "reply"]

  let id: String
  let verb: String
  let signIn: String
  let account: String
  let emails: [MailItem]
  /// Of an answer.
  let text: String?
  let at: Int64

  /// As src/push/native.ts reads it.
  func toBytes() throws -> Data {
    var fields: [String: Any] = ["id": id, "verb": verb, "signIn": signIn, "account": account, "emails": emails.map(\.fields), "at": at]
    if let text { fields["text"] = text }
    return try JSONSerialization.data(withJSONObject: fields)
  }

  static func read(_ bytes: Data) -> Act? {
    guard let fields = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any], let id = fields["id"] as? String,
      let verb = fields["verb"] as? String, let signIn = fields["signIn"] as? String, let account = fields["account"] as? String,
      let emails = fields["emails"] as? [Any], let at = fields["at"] as? NSNumber
    else { return nil }
    return Act(
      id: id, verb: verb, signIn: signIn, account: account, emails: emails.compactMap(MailItem.read), text: fields["text"] as? String,
      at: at.int64Value)
  }
}

/// The box between a tap on a notice and JavaScript, that may not be running. Only the app's own
/// process has it: it is in its own container, and not in the group.
///
/// An act is on the disk, sealed, before anything says that it was done, and stays until the app
/// says that it is in `own.db`. The app may take one twice if it is closed between the two, and
/// for that each one has a name that is always the same (Acts.kt, src/push/acts.ts).
final class Acts {
  static let keys = "muu.push.box"
  private static let key = "acts"

  private let shelf: Shelf
  private let seal: Seal
  private let lock = NSRecursiveLock()
  private weak var owner: AnyObject?

  init(_ shelf: Shelf, _ seal: Seal) {
    self.shelf = shelf
    self.seal = seal
  }

  /// False when it is there already: a second tap is not a second act.
  @discardableResult
  func add(_ act: Act) throws -> Bool {
    try lock.withLock {
      if try shelf.names().contains(checked(act.id)) { return false }
      try shelf.write(act.id, seal.close(Self.key, act.toBytes()))
      return true
    }
  }

  /// Oldest first. Empty for who is not the owner; whoever asks first is, until it leaves.
  func take(_ who: AnyObject) throws -> [Act] {
    try lock.withLock {
      if owner == nil { owner = who }
      guard owner === who else { return [] }
      return try shelf.names().compactMap(read).sorted { $0.at < $1.at }
    }
  }

  func leave(_ who: AnyObject) { lock.withLock { if owner === who { owner = nil } } }

  func done(_ id: String) throws { try lock.withLock { try shelf.delete(checked(id)) } }

  /// False also when nobody knows.
  var isEmpty: Bool { lock.withLock { (try? shelf.names().isEmpty) ?? false } }

  /// Of a sign-in that leaves. What does not open goes too: nobody could do it.
  func eraseOf(_ signIn: String) -> Bool {
    lock.withLock {
      do {
        for id in try shelf.names() {
          let act = try read(id)
          if act == nil || act?.signIn == signIn { try shelf.delete(id) }
        }
        return try shelf.names().allSatisfy { try read($0)?.signIn != signIn }
      } catch { return false }
    }
  }

  private func read(_ id: String) throws -> Act? { try shelf.read(id).flatMap { try seal.open(Self.key, $0) }.flatMap(Act.read) }
}

/// From a tap on a button of a notice to the box. iOS hands it over only after the phone was unlocked.
struct Acting {
  let phone: PushPhone
  let notices: Notices
  let acts: Acts
  let clock: () -> Int64

  /// True when there is something for the app to do. Call it with the turn of the phone. `info`: as the
  /// system gives it back. Of a notice that neither the app nor its extension wrote, nothing is done.
  func take(_ verb: String, _ info: [AnyHashable: Any], _ text: String?) -> Bool {
    guard let about = phone.stamp().read(info), Act.verbs.contains(verb), about.what == .thread, !about.emails.isEmpty, let place = Self.place(phone, about.signIn, about.account) else { return false }
    let words = text?.trimmingCharacters(in: .whitespacesAndNewlines)
    if verb == "reply", words?.isEmpty != false {
      try? notices.back(place, about)
      return false
    }
    // The same tap has the same name, and what is typed is each time another thing.
    let id = verb == "reply" ? UUID().uuidString.lowercased() : Self.name(verb, place, about.emails)
    // Who wrote, and what about, stays on the screen and is not written down.
    let emails = about.emails.map { MailItem(id: $0.id, threadId: $0.threadId, mailboxIds: $0.mailboxIds, receivedAt: $0.receivedAt) }
    do {
      try acts.add(Act(id: id, verb: verb, signIn: place.signIn, account: place.info.id, emails: emails, text: verb == "reply" ? words : nil, at: clock()))
    } catch {
      try? notices.answered(place, id, about.emails, verb == "reply" ? .replyFailed : .actFailed)
      return false
    }
    return true
  }

  /// Nil for one that left: its notices do nothing any more.
  static func place(_ phone: PushPhone, _ signIn: String?, _ account: String?) -> Place? {
    guard let signIn, let account, let all = try? phone.subscriptions.all() else { return nil }
    return all.filter { $0.signIn == signIn }.compactMap { $0.account(account) }.first.map { Place(signIn: signIn, info: $0) }
  }

  private static func name(_ verb: String, _ place: Place, _ emails: [MailItem]) -> String {
    let text = ([verb, place.group] + emails.map(\.id)).joined(separator: "\n")
    return String(Base64Url.encode(Data(SHA256.hash(data: Data(text.utf8)))).prefix(32))
  }
}

/// The one notice that nobody sends: iOS has it, and shows it by itself on its day.
enum Reminder {
  static let name = "muu.lapsing"

  static func request(_ at: Date, _ content: UNNotificationContent, now: Date = Date()) -> UNNotificationRequest {
    UNNotificationRequest(identifier: name, content: content, trigger: UNTimeIntervalNotificationTrigger(timeInterval: max(60, at.timeIntervalSince(now)), repeats: false))
  }

  static func set(_ at: Date?, _ content: UNNotificationContent) throws {
    guard let at else { return cancel() }
    // What it said is over.
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [name])
    let failure: Error?? = SystemScreen.waiting { done in UNUserNotificationCenter.current().add(request(at, content)) { done($0) } }
    if let failure, let failure { throw failure }
  }

  static func cancel() {
    UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [name])
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [name])
  }
}

/// What arrives for the app itself and not for the extension: the silent ones, and one that the extension
/// did not open in time while the app was in front.
final class Silent: Host {
  private let notices: Notices
  private let screen: Screen
  private let isVisible: Bool

  private init(_ notices: Notices, _ screen: Screen, _ isVisible: Bool) {
    self.notices = notices
    self.screen = screen
    self.isVisible = isVisible
  }

  /// Call it with the turn of the phone.
  @discardableResult
  static func take(_ payload: Any?, _ phone: PushPhone, _ screen: Screen, isVisible: Bool, isLeft: @escaping () -> Bool) -> Verdict {
    let verdict = Taking(subscriptions: phone.subscriptions, host: Silent(phone.notices(screen), screen, isVisible), clock: now, isLeft: isLeft)
      .take(payload, isVisible: isVisible, renewAt: phone.settings.renewAt ?? .max)
    if let number = phone.number() { screen.number(number) }
    return verdict
  }

  func show(_ verdict: Verdict) throws {
    func put(_ place: Place, _ content: UNMutableNotificationContent) throws {
      // With the app in front nothing sounds, and it is seen as one that the extension opened.
      if isVisible { content.sound = nil }
      try screen.put("\(place.group)\(UUID().uuidString)", content)
    }
    switch verdict {
    case .picture(let of, let account, let picture): try notices.keepOnly(Place(signIn: of.signIn, info: account), picture)
    case .mail(let of, let account, let mail):
      let place = Place(signIn: of.signIn, info: account)
      try put(place, notices.mail(place, mail))
    case .sendFailed(let of, let account, _):
      let place = Place(signIn: of.signIn, info: account)
      try put(place, notices.sendFailed(place))
    case .deviceAdded(let of, let account, _):
      let place = Place(signIn: of.signIn, info: account)
      try put(place, notices.deviceAdded(place))
    case .revoked(let of, _): try screen.put("\(of.signIn)/revoked", notices.revoked(of))
    default: return
    }
  }

  func neutral() throws { try screen.put("neutral", notices.neutral()) }
  func later() throws { Later.ask() }
}
