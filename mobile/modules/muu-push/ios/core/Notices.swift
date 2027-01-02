import CryptoKit
import Foundation
import UserNotifications

/// What is on the screen of the phone. Each call answers before it returns, and may take its time.
protocol Screen {
  func shown() -> [Shown]
  func put(_ id: String, _ content: UNNotificationContent) throws
  func take(_ ids: [String])
  func number(_ count: Int)
}

/// One notice as the system gives it back.
struct Shown {
  let id: String
  let info: [AnyHashable: Any]
}

/// The account of a notice, by the sign-in it came through.
struct Place {
  let signIn: String
  let info: AccountInfo

  /// What everything of it is called on the screen. The system keeps together what has the same.
  var group: String { "\(signIn)/\(info.id)/" }
}

/// What goes with a notice for whoever finds it on the screen, or gets a tap on it.
struct About {
  enum What: String { case thread, more, neutral, about, verify, revoked, answer }

  private static let key = "muu.about"

  var what: What
  var signIn: String?
  var account: String?
  var thread: String?
  var emails: [MailItem] = []
  var more = 0
  var isReturned = false
  var draft: String?
  /// Told without a sound and without showing itself over what the person is doing.
  var isQuiet = false

  /// Only this: what Apple brought does not stay with it.
  var info: [AnyHashable: Any] {
    var all: [String: Any] = ["what": what.rawValue, "emails": emails.map(\.fields), "more": more, "returned": isReturned, "quiet": isQuiet]
    for (name, value) in [("signIn", signIn), ("account", account), ("thread", thread), ("draft", draft)] { if let value { all[name] = value } }
    return [Self.key: all]
  }

  static func read(_ info: [AnyHashable: Any]) -> About? {
    guard let all = info[key] as? [String: Any], let what = (all["what"] as? String).flatMap(What.init) else { return nil }
    return About(
      what: what, signIn: all["signIn"] as? String, account: all["account"] as? String, thread: all["thread"] as? String,
      emails: (all["emails"] as? [Any] ?? []).compactMap(MailItem.read), more: all["more"] as? Int ?? 0, isReturned: all["returned"] as? Bool ?? false,
      draft: all["draft"] as? String, isQuiet: all["quiet"] as? Bool ?? false)
  }
}

/// Says which notices this app wrote. Whoever talks to Apple can put one on the screen with anything
/// inside, and what a button will act on is read from there: it is believed only with the mark of a key
/// that the app and its extension have, and nobody on the way.
struct Stamp {
  private static let key = "muu.stamp"
  /// Nil: the phone could not give it. Then nothing is marked, and no button does anything.
  let secret: SymmetricKey?

  func info(_ about: About) -> [AnyHashable: Any] {
    var info = about.info
    if let secret, let words = Self.words(about) { info[Self.key] = Data(HMAC<SHA256>.authenticationCode(for: words, using: secret)) }
    return info
  }

  /// Nil for what somebody else wrote, or changed.
  func read(_ info: [AnyHashable: Any]) -> About? {
    guard let secret, let about = About.read(info), let mark = info[Self.key] as? Data, let words = Self.words(about),
      HMAC<SHA256>.isValidAuthenticationCode(mark, authenticating: words, using: secret)
    else { return nil }
    return about
  }

  /// The same ones each time, whatever order the system gives them back in.
  private static func words(_ about: About) -> Data? {
    guard let all = about.info as? [String: Any] else { return nil }
    return try? JSONSerialization.data(withJSONObject: all, options: .sortedKeys)
  }
}

/// What is said, and nothing else is remembered of it: what each notice has inside is read back from
/// the system. So there is no list of senders and subjects on the disk of ours.
///
/// One notice for each conversation, together by account. With the phone locked and what is private
/// hidden, the system shows in their place only how many there are (`categories`).
///
/// The extension cannot choose the name of the notice that arrived, nor make it not be there: it only
/// fills it in. That is why what there was of the same conversation is taken away, and not written over.
final class Notices {
  private static let mostTogether = 20
  private static let mostLines = 6

  private let screen: Screen
  private let stamp: Stamp
  /// What the button that takes a message away does.
  private let removal: String
  /// With more than one on the phone, each notice says whose it is.
  private let isOneAccount: Bool

  init(_ screen: Screen, _ stamp: Stamp, removal: String, isOneAccount: Bool) {
    self.screen = screen
    self.stamp = stamp
    self.removal = removal
    self.isOneAccount = isOneAccount
  }

  private struct Thread {
    var ids: [String]
    var emails: [MailItem]
    var isReturned: Bool
  }

  // ---------------------------------------------------------------------------
  // what arrives
  // ---------------------------------------------------------------------------

  /// What the notice that arrived says: the newest conversation in it. Any other is put next to it,
  /// and what arrives together sounds once.
  func mail(_ place: Place, _ notice: Notice.Mail) throws -> UNMutableNotificationContent {
    let before = threads(place)
    var order: [String] = []
    var fresh: [String: [MailItem]] = [:]
    for email in notice.emails where !email.isRedacted {
      if fresh[email.threadId] == nil { order.append(email.threadId) }
      fresh[email.threadId, default: []].append(email)
    }
    var said: [(name: String, content: UNMutableNotificationContent, newest: Int64)] = []
    var old: [String] = []
    for thread in order {
      let emails = fresh[thread]!
      let known = (before[thread]?.emails ?? []).filter { one in !emails.contains { $0.id == one.id } }
      let all = Array((known + emails).enumerated().sorted { ($0.element.at, $0.offset) < ($1.element.at, $1.offset) }.map(\.element).suffix(Self.mostTogether))
      said.append((Self.name(place, thread), content(place, thread, all, notice.isReturned), emails.map(\.at).max() ?? 0))
      old += before[thread]?.ids ?? []
    }
    // The first of those that are as new is the newest: so the server orders them.
    said = said.enumerated().sorted { ($0.element.newest, $1.offset) > ($1.element.newest, $0.offset) }.map(\.element)
    let unnamed = notice.emails.filter(\.isRedacted).count + notice.omitted
    if unnamed > 0 {
      let (ids, more) = self.more(place)
      said.append((place.group + "more", count(place, more + unnamed, isBesides: !said.isEmpty || !before.isEmpty), 0))
      old += ids
    }
    guard let first = said.first else { return neutral() }
    // The others first: if one cannot be put, nothing was taken away and this one says that there is mail.
    for (name, content, _) in said.dropFirst() {
      content.sound = nil
      try screen.put(name, content)
    }
    let others = Set(said.dropFirst().map(\.name))
    screen.take(old.filter { !others.contains($0) })
    return first.content
  }

  /// What was read, moved or thrown away somewhere else goes from here. Nothing sounds.
  func keepOnly(_ place: Place, _ picture: Picture) throws {
    guard let live = picture.live else { return }
    let all = threads(place)
    // What came back is told also when it is read: that is not in the picture.
    for (thread, one) in all where !one.isReturned { try replace(place, thread, one, one.emails.filter { live.contains($0.id) }) }
    let named = all.values.flatMap(\.emails).filter { live.contains($0.id) }.count
    let (ids, before) = more(place)
    let left = min(before, live.count - named)
    if left <= 0 { screen.take(ids) } else if left < before { try renew(place.group + "more", ids, count(place, left, isBesides: named > 0)) }
  }

  /// The person saw these in the app, or did something with them there.
  func seen(_ place: Place, _ ids: Set<String>) throws {
    for (thread, one) in threads(place) { try replace(place, thread, one, one.emails.filter { !ids.contains($0.id) }) }
  }

  private func replace(_ place: Place, _ thread: String, _ before: Thread, _ left: [MailItem]) throws {
    if left.count == before.emails.count { return }
    if left.isEmpty { screen.take(before.ids) } else { try renew(Self.name(place, thread), before.ids, content(place, thread, left, before.isReturned)) }
  }

  /// In the place of those, and nobody hears of it.
  private func renew(_ name: String, _ ids: [String], _ content: UNMutableNotificationContent) throws {
    try screen.put(name, quiet(content))
    screen.take(ids.filter { $0 != name })
  }

  // ---------------------------------------------------------------------------
  // what there is to say
  // ---------------------------------------------------------------------------

  /// Those there were go: one of these says as much as ten.
  func neutral() -> UNMutableNotificationContent {
    screen.take(screen.shown().filter { About.read($0.info)?.what == .neutral }.map(\.id))
    return said(.new, "", About(what: .neutral))
  }

  func sendFailed(_ place: Place) -> UNMutableNotificationContent { said(.sendFailed, place.info.address, about(place, .about)) }

  func deviceAdded(_ place: Place) -> UNMutableNotificationContent {
    said(.deviceAdded, Say.deviceAddedBody.with(place.info.address), about(place, .about))
  }

  /// What is on the screen of that session is not to be read any more. If there was nothing to close, the app shows it again.
  func revoked(_ of: Subscription) -> UNMutableNotificationContent {
    erase(of.signIn)
    return said(.revoked, of.accounts.first?.address ?? Say.revokedBody.text, About(what: .revoked, signIn: of.signIn))
  }

  func notRevoked(_ signIn: String) {
    screen.take(shown { $0.what == .revoked && $0.signIn == signIn })
  }

  /// The proof that the server asks for came with the app closed, and iOS does not let it not be shown.
  func ready() -> UNMutableNotificationContent { quiet(said(.ready, Say.readyBody.text, About(what: .verify))) }

  /// The subscriptions are about to end, and only the app in front of somebody makes others.
  func lapsing() -> UNMutableNotificationContent { said(.lapsing, Say.lapsingBody.text, About(what: .about)) }

  /// An answer that did not leave and is a draft, that this opens. Nil: there is no reason to say it any more.
  func kept(_ place: Place, _ act: String, _ why: Say?) throws {
    let name = "\(place.group)draft/\(act)"
    guard let why else { return screen.take([name]) }
    var about = self.about(place, .about)
    about.draft = act
    try screen.put(name, said(.kept, why.text, about))
  }

  /// How something goes that was done from a notice, that iOS took off the screen. `note` nil: there is nothing to say.
  func answered(_ place: Place, _ act: String, _ emails: [MailItem], _ note: Say?) throws {
    let name = "\(place.group)answer/\(act)"
    guard let note, let last = emails.last else { return screen.take([name]) }
    var about = self.about(place, .answer)
    about.emails = emails
    about.thread = last.threadId
    // A tap shows the message. It has no buttons: what was asked is not to be asked again.
    try screen.put(name, quiet(content(place, last.threadId, emails, false, about: about, note: note.text)))
  }

  /// The notice as it was: the person touched a button and wrote nothing.
  func back(_ place: Place, _ about: About) throws {
    guard let thread = about.thread, !about.emails.isEmpty else { return }
    try screen.put(Self.name(place, thread), quiet(content(place, thread, about.emails, about.isReturned)))
  }

  /// Everything of a sign-in that is on the screen.
  func erase(_ signIn: String) { screen.take(shown { $0.signIn == signIn }) }

  /// Everything of the sign-ins that are not here any more. What is of none stays.
  func keepOnly(_ signIns: Set<String>) { screen.take(shown { $0.signIn.map { !signIns.contains($0) } ?? false }) }

  func quiet(_ content: UNMutableNotificationContent) -> UNMutableNotificationContent {
    content.sound = nil
    content.interruptionLevel = .passive
    if var about = About.read(content.userInfo) {
      // Only what had our mark has it after.
      let isOurs = stamp.read(content.userInfo) != nil
      about.isQuiet = true
      content.userInfo = isOurs ? stamp.info(about) : about.info
    }
    return content
  }

  // ---------------------------------------------------------------------------
  // one conversation
  // ---------------------------------------------------------------------------

  private static func name(_ place: Place, _ thread: String) -> String { "\(place.group)t/\(thread)" }

  private func about(_ place: Place, _ what: About.What) -> About { About(what: what, signIn: place.signIn, account: place.info.id) }

  private func content(_ place: Place, _ thread: String, _ emails: [MailItem], _ isReturned: Bool, about: About? = nil, note: String? = nil)
    -> UNMutableNotificationContent
  {
    let content = UNMutableNotificationContent()
    var names: [String] = []
    for name in emails.compactMap(\.from) where !name.isEmpty && !names.contains(name) { names.append(name) }
    let title = names.isEmpty ? Say.new.text : names.joined(separator: ", ")
    content.title = emails.count > 1 ? "\(title)  \(emails.count)" : title
    content.subtitle = [isReturned ? Say.returned.text : nil, isOneAccount ? nil : place.info.address].compactMap { $0 }.joined(separator: " · ")
    let lines = emails.suffix(Self.mostLines).reversed().map { one in
      let subject = one.subject.flatMap { $0.isEmpty ? nil : $0 } ?? Say.noSubject.text
      return names.count > 1 ? "\(one.from ?? "")  \(subject)" : subject
    }
    content.body = note ?? lines.joined(separator: "\n")
    content.threadIdentifier = place.group
    content.sound = .default
    if let about {
      content.userInfo = stamp.info(about)
      content.categoryIdentifier = Self.answer
    } else {
      var own = self.about(place, .thread)
      (own.thread, own.emails, own.isReturned) = (thread, emails, isReturned)
      content.userInfo = stamp.info(own)
      content.categoryIdentifier = Self.category(canWrite: place.info.canWrite, removal: removal)
    }
    return content
  }

  /// Those that the server says nothing of, or that did not fit.
  private func count(_ place: Place, _ more: Int, isBesides: Bool) -> UNMutableNotificationContent {
    let content = UNMutableNotificationContent()
    content.title = isBesides ? Say.more(more) : Say.many(more)
    content.body = place.info.address
    content.threadIdentifier = place.group
    content.sound = .default
    content.categoryIdentifier = Self.plain
    var about = self.about(place, .more)
    about.more = more
    content.userInfo = stamp.info(about)
    return content
  }

  private func said(_ title: Say, _ body: String, _ about: About) -> UNMutableNotificationContent {
    let content = UNMutableNotificationContent()
    content.title = title.text
    content.body = body
    content.sound = .default
    content.categoryIdentifier = Self.general
    content.userInfo = stamp.info(about)
    if let signIn = about.signIn { content.threadIdentifier = "\(signIn)/about" }
    return content
  }

  // ---------------------------------------------------------------------------
  // the system
  // ---------------------------------------------------------------------------

  /// Whoever wrote them: these are only taken off.
  private func shown(_ isIt: (About) -> Bool) -> [String] { screen.shown().filter { About.read($0.info).map(isIt) ?? false }.map(\.id) }

  /// Only ours: what they have inside is said again in the next one, with our mark.
  private func threads(_ place: Place) -> [String: Thread] {
    var all: [String: Thread] = [:]
    for one in screen.shown() {
      guard let about = stamp.read(one.info), about.what == .thread, about.signIn == place.signIn, about.account == place.info.id,
        let thread = about.thread, !about.emails.isEmpty
      else { continue }
      var found = all[thread] ?? Thread(ids: [], emails: [], isReturned: about.isReturned)
      found.ids.append(one.id)
      found.emails += about.emails.filter { email in !found.emails.contains { $0.id == email.id } }
      all[thread] = found
    }
    return all
  }

  private func more(_ place: Place) -> (ids: [String], count: Int) {
    let all = screen.shown().compactMap { one in stamp.read(one.info).map { (one.id, $0) } }
      .filter { $0.1.what == .more && $0.1.signIn == place.signIn && $0.1.account == place.info.id }
    return (all.map(\.0), all.reduce(0) { $0 + $1.1.more })
  }

  static let plain = "muu.mail"
  static let general = "muu.about"
  /// How something goes that was done: hidden, it does not count as mail.
  static let answer = "muu.answer"
  static func category(canWrite: Bool, removal: String) -> String { "muu.mail.\(canWrite ? "reply." : "")\(removal == "delete" ? "delete" : "archive")" }

  /// The buttons. All of them write, so all of them are for who can unlock the phone: iOS asks before it
  /// hands any of them over.
  static func categories() -> Set<UNNotificationCategory> {
    func button(_ verb: String, _ title: Say, _ options: UNNotificationActionOptions = []) -> UNNotificationAction {
      UNNotificationAction(identifier: verb, title: title.text, options: options.union(.authenticationRequired))
    }
    let reply = UNTextInputNotificationAction(
      identifier: "reply", title: Say.reply.text, options: .authenticationRequired, textInputButtonTitle: Say.send.text, textInputPlaceholder: "")
    let read = button("read", .read)
    let (archive, delete) = (button("archive", .archive), button("delete", .delete, .destructive))
    var mail: [UNNotificationCategory] = []
    for remove in [archive, delete] {
      mail.append(hidden(category(canWrite: true, removal: remove.identifier), [reply, remove, read]))
      mail.append(hidden(category(canWrite: false, removal: remove.identifier), [remove, read]))
    }
    // What its title says is of nobody.
    let about = UNNotificationCategory(
      identifier: general, actions: [], intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: Say.account.text, options: .hiddenPreviewsShowTitle)
    return Set(mail + [hidden(plain, []), hidden(answer, [], .account), about])
  }

  /// Hidden, a notice says neither who nor what: only how many there are together.
  private static func hidden(_ name: String, _ actions: [UNNotificationAction], _ words: Say = .hidden) -> UNNotificationCategory {
    UNNotificationCategory(identifier: name, actions: actions, intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: words.text, options: [])
  }
}

/// The system's own.
struct SystemScreen: Screen {
  private var center: UNUserNotificationCenter { .current() }
  /// Past it nobody waits for the system any more, whatever was asked.
  var end = Date.distantFuture

  func shown() -> [Shown] {
    Self.waiting(end) { done in center.getDeliveredNotifications { done($0.map { Shown(id: $0.request.identifier, info: $0.request.content.userInfo) }) } } ?? []
  }

  func put(_ id: String, _ content: UNNotificationContent) throws {
    let failure: Error?? = Self.waiting(end) { done in center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { done($0) } }
    guard let failure else { throw Turn.TooLong() }
    if let failure { throw failure }
  }

  func take(_ ids: [String]) {
    if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
  }

  func number(_ count: Int) { center.setBadgeCount(count) { _ in } }

  /// Nil when it did not answer: it is another process, and is given 5 seconds, or until `end`.
  static func waiting<T>(_ end: Date = .distantFuture, _ ask: (@escaping (T) -> Void) -> Void) -> T? {
    let (lock, answered) = (NSLock(), DispatchSemaphore(value: 0))
    var answer: T?
    ask { said in
      lock.withLock { answer = said }
      answered.signal()
    }
    _ = answered.wait(timeout: .now() + max(0, min(5, end.timeIntervalSinceNow)))
    return lock.withLock { answer }
  }
}

extension PushPhone {
  func notices(_ screen: Screen = SystemScreen()) -> Notices {
    let accounts = Set(((try? subscriptions.all()) ?? []).flatMap { one in one.accounts.map { Place(signIn: one.signIn, info: $0).group } })
    return Notices(screen, stamp(), removal: settings.removal, isOneAccount: accounts.count <= 1)
  }

  /// The one on the icon: what is not read, in all the accounts.
  func number() -> Int? { try? subscriptions.unread() }
}
