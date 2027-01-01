internal import Expo
import ExpoModulesCore
import React
import UIKit

/// Runs what the app does with nobody looking (src/push/task.ts), with or without its screens, and asks
/// iOS for the time that it takes: something more than half a minute, and not a second of more.
///
/// **In the one engine that there is.** React Native keeps one for the whole process and the screens use
/// that same one when somebody opens the app meanwhile. That is what makes one line of each account, and
/// one renewal of its session at a time, be true also here (docs/specs/L2-mobile-store.md §12.2).
///
/// Of the thread of the screen, all of it.
final class Work {
  static let shared = Work()
  private static let seconds: TimeInterval = 25

  /// The app said that something is left to do when there is a connection.
  var isWaiting = false {
    didSet { isWaiting ? Later.ask() : Later.cancel() }
  }
  private var isAsked = false
  private var waiting: [UUID: () -> Void] = [:]

  /// `done` is called once: when JavaScript says so, when the time ends, or with what this gives back.
  @discardableResult
  func run(_ done: @escaping () -> Void) -> () -> Void {
    let id = UUID()
    var time = UIBackgroundTaskIdentifier.invalid
    let end = { [self] in
      guard waiting.removeValue(forKey: id) != nil else { return }
      done()
      if time != .invalid { UIApplication.shared.endBackgroundTask(time) }
    }
    waiting[id] = end
    time = UIApplication.shared.beginBackgroundTask(withName: "muu.push", expirationHandler: end)
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.seconds, execute: end)
    // Whatever this does not get to do is in the box, and is asked for again.
    Later.ask()
    isAsked = true
    startEngine()
    MuuPushModule.tell("onWork")
    return end
  }

  /// JavaScript begins. What is asked after this is another time.
  func take() -> Bool {
    defer { isAsked = false }
    return isAsked
  }

  func done() {
    if isAsked { return }
    for end in waiting.values { end() }
  }

  /// A window starts it, and iOS may give none to an app that nobody opened. The window that comes later uses this one.
  private func startEngine() {
    guard let factory = (UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider)?.reactNativeFactory,
      factory.rootViewFactory.reactHost == nil
    else { return }
    // Not `.default()`: in an app that is not for development it gives nothing, where it says that it always gives one.
    factory.rootViewFactory.initializeReactHost(
      launchOptions: nil, bundleConfiguration: factory.bundleConfiguration,
      devMenuConfiguration: factory.devMenuConfiguration ?? RCTDevMenuConfiguration())
  }
}

/// The name of this phone for Apple, that is asked for only when somebody wants notices.
final class PhoneToken {
  static let shared = PhoneToken()
  private static let seconds: TimeInterval = 30
  private let lock = NSLock()
  private var known: String?
  private var waiting: [(Result<String, Error>) -> Void] = []

  func ask(_ done: @escaping (Result<String, Error>) -> Void) {
    #if targetEnvironment(simulator)
      // Apple is not reached from here: an invented one, for the relay of a test. No app for a phone has this line.
      // Registered all the same: without it iOS hands no silent one to the app.
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
      done(.success(String(repeating: "5a", count: 32)))
    #else
      let known = lock.withLock { () -> String? in
        if self.known == nil { waiting.append(done) }
        return self.known
      }
      if let known { return done(.success(known)) }
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.seconds) { [self] in
        if lock.withLock({ !waiting.isEmpty }) { arrived(.failure(NoTokenException())) }
      }
    #endif
  }

  /// Apple may also bring another one when nobody asked.
  func arrived(_ said: Result<String, Error>) {
    let (all, isNew) = lock.withLock { () -> ([(Result<String, Error>) -> Void], Bool) in
      let before = known
      if case .success(let token) = said { known = token }
      defer { waiting = [] }
      return (waiting, before != nil && before != known)
    }
    for done in all { done(said) }
    if isNew { MuuPushModule.tell("onToken") }
  }

  func forget() {
    lock.withLock { known = nil }
    DispatchQueue.main.async { UIApplication.shared.unregisterForRemoteNotifications() }
  }

  /// Which of Apple's two services knows this app: what it was signed with says it. One of the store has no
  /// such file, and is of the real one.
  static let platform: String = {
    #if targetEnvironment(simulator)
      return "apns-sandbox"
    #else
      guard let path = Bundle.main.path(forResource: "embedded", ofType: "mobileprovision"),
        let bytes = try? Data(contentsOf: URL(fileURLWithPath: path)), let start = bytes.range(of: Data("<?xml".utf8)),
        let end = bytes.range(of: Data("</plist>".utf8), in: start.lowerBound..<bytes.endIndex),
        let all = (try? PropertyListSerialization.propertyList(from: Data(bytes[start.lowerBound..<end.upperBound]), format: nil)) as? [String: Any],
        let rights = all["Entitlements"] as? [String: Any]
      else { return "apns" }
      return rights["aps-environment"] as? String == "development" ? "apns-sandbox" : "apns"
    #endif
  }()
}

final class NoTokenException: Exception, @unchecked Sendable {
  override var code: String { "ERR_TRANSPORT" }
  override var reason: String { "The phone could not be registered" }
}
