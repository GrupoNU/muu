import BackgroundTasks
import ExpoModulesCore
import MuuDevice
import UIKit
import UserNotifications

/// The notices, for the app's own process.
enum PushApp {
  /// Nil in an app that was built without them.
  static let phone = PushPhone.here(isApp: true)
  static let screen = SystemScreen()
  private static let box = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("push", isDirectory: true)
  static let acts = Acts(FileShelf(box.appendingPathComponent("acts")), PhoneSeal(SealingKeys(Acts.keys), canMake: true))

  /// What touches the Keychain, the disk or the system, one thing after another and away from the screen.
  static let line = DispatchQueue(label: "muu.push", qos: .userInitiated)

  /// The keys that a former installation left: iOS deletes the files of both folders with the app.
  static func begin() throws {
    guard let group = PushPhone.group, let folder = PushPhone.folder else { return }
    try FormerInstallation.forget("muu.push.installed", in: .standard, folder: folder, keys: SealingKeys(PushPhone.keys, group: group))
    try FormerInstallation.forget("muu.push.box.installed", in: .standard, folder: box, keys: SealingKeys(Acts.keys))
  }
}

/// What iOS tells the app of its notices, from the first moment of the process: a tap may be what
/// started it.
public final class PushStart: ExpoAppDelegateSubscriber, UNUserNotificationCenterDelegate {
  public func application(
    _ application: UIApplication, willFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    guard PushApp.phone != nil else { return true }
    // When it cannot be known now, the next start asks again.
    try? PushApp.begin()
    UNUserNotificationCenter.current().delegate = self
    UNUserNotificationCenter.current().setNotificationCategories(Notices.categories())
    if let name = Later.name {
      BGTaskScheduler.shared.register(forTaskWithIdentifier: name, using: .main) { task in
        let work = Work.shared
        let isOver = work.run { task.setTaskCompleted(success: !work.isWaiting) }
        task.expirationHandler = { DispatchQueue.main.async(execute: isOver) }
      }
    }
    return true
  }

  /// What is on the screen of an account that is not here goes, also what iOS put there while it left.
  public func applicationDidBecomeActive(_ application: UIApplication) {
    guard let phone = PushApp.phone else { return }
    PushApp.line.async {
      _ = try? phone.turn.take {
        phone.notices().keepOnly(Set(try phone.subscriptions.all().map(\.signIn)))
      }
    }
  }

  public func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
    PhoneToken.shared.arrived(.success(token.map { String(format: "%02x", $0) }.joined()))
  }

  public func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    PhoneToken.shared.arrived(.failure(error))
  }

  /// The silent ones. Without JavaScript, although iOS starts the app for them.
  public func application(
    _ application: UIApplication, didReceiveRemoteNotification info: [AnyHashable: Any],
    fetchCompletionHandler done: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    guard let phone = PushApp.phone, let payload = info["muu"] else { return done(.noData) }
    PushApp.line.async {
      let taken = try? phone.turn.take { Silent.take(payload, phone, PushApp.screen, isVisible: false) { !PushApp.acts.isEmpty } }
      done(taken == nil ? .failed : .newData)
    }
  }

  /// With the app in front: told, and without a sound.
  public func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notice: UNNotification,
    withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    let info = notice.request.content.userInfo
    if let about = About.read(info) {
      if about.what == .verify { MuuPushModule.tell("onVerification") }
      return done(about.what == .verify ? [] : about.isQuiet ? [.list, .badge] : [.list, .banner, .badge])
    }
    // As Apple brought it: the extension did not open it, and here there is time to.
    done([])
    guard let phone = PushApp.phone, let payload = info["muu"] else { return }
    PushApp.line.async {
      let verdict = try? phone.turn.take { Silent.take(payload, phone, PushApp.screen, isVisible: true) { !PushApp.acts.isEmpty } }
      if case .verify? = verdict { MuuPushModule.tell("onVerification") }
    }
  }

  /// A tap, or a button. `done`, or iOS takes the time away.
  public func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void
  ) {
    let verb = response.actionIdentifier
    guard let phone = PushApp.phone, let about = About.read(response.notification.request.content.userInfo) else { return done() }
    if verb == UNNotificationDefaultActionIdentifier {
      Opening.shared.asked(about)
      return done()
    }
    let text = (response as? UNTextInputNotificationResponse)?.userText
    let info = response.notification.request.content.userInfo
    PushApp.line.async {
      let isWork = (try? phone.turn.take { Acting(phone: phone, notices: phone.notices(), acts: PushApp.acts, clock: now).take(verb, info, text) }) == true
      DispatchQueue.main.async {
        if isWork { Work.shared.run(done) } else { done() }
      }
    }
  }
}

/// A tap on a notice, on its way to the app. It waits here, in the memory of the process: in a link,
/// any other app could write one.
final class Opening {
  static let shared = Opening()
  private let lock = NSLock()
  private var waiting: [String: String]?

  func asked(_ about: About) {
    guard let signIn = about.signIn, let account = about.account else { return }
    var to = ["signIn": signIn, "account": account]
    if about.what == .thread || about.what == .answer { to["email"] = about.emails.last?.id }
    to["draft"] = about.draft
    lock.withLock { waiting = to }
    MuuPushModule.tell("onOpening")
  }

  /// Once: the app shows it, and going back does not bring it again.
  func take() -> [String: String]? {
    lock.withLock {
      defer { waiting = nil }
      return waiting
    }
  }
}
