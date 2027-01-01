import ExpoModulesCore
import Foundation
import UIKit
import UserNotifications

/// What the app asks of the notices (src/push/native.ts). No private key passes through here, nor
/// anything of a notice but what the person did with it.
public final class MuuPushModule: Module {
  private static weak var current: MuuPushModule?

  /// Nobody hears it when JavaScript is not running: what counts is on the disk, and this only says to look.
  static func tell(_ event: String) { current?.sendEvent(event) }

  private final class NoPhoneException: Exception, @unchecked Sendable {
    override var code: String { "ERR_NO_TRANSPORT" }
    override var reason: String { "Nobody brings notices to this app" }
  }

  private func phone() throws -> PushPhone {
    guard let phone = PushApp.phone else { throw NoPhoneException() }
    return phone
  }

  /// Nothing arrives, nor is touched, in the middle.
  private func inTurn<T>(_ work: (PushPhone) throws -> T) throws -> T {
    let phone = try self.phone()
    return try phone.turn.take { try work(phone) }
  }

  public func definition() -> ModuleDefinition {
    Name("MuuPush")
    Events("onToken", "onVerification", "onOpening", "onWork")

    OnCreate { Self.current = self }
    OnDestroy {
      PushApp.acts.leave(self)
      if Self.current === self { Self.current = nil }
    }

    // -------------------------------------------------------------------------
    // the phone
    // -------------------------------------------------------------------------

    /// `none`: this app was built without, or Apple did not give it the group.
    Function("obstacle") { () -> String? in PushApp.phone == nil ? "none" : nil }
    Function("platform") { () -> String in PhoneToken.platform }
    AsyncFunction("token") { (promise: Promise) in
      guard PushApp.phone != nil else { return promise.reject(NoPhoneException()) }
      PhoneToken.shared.ask { said in
        switch said {
        case .success(let token): promise.resolve(token)
        case .failure: promise.reject(NoTokenException())
        }
      }
    }
    AsyncFunction("forgetToken") { PhoneToken.shared.forget() }
    Function("isAllowed") { () -> Bool in
      let settings = SystemScreen.waiting { done in UNUserNotificationCenter.current().getNotificationSettings { done($0.authorizationStatus) } }
      return settings == .authorized || settings == .provisional || settings == .ephemeral
    }
    AsyncFunction("ask") { (promise: Promise) in
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in promise.resolve() }
    }
    Function("openSettings") {
      DispatchQueue.main.async {
        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
      }
    }

    // -------------------------------------------------------------------------
    // the subscriptions
    // -------------------------------------------------------------------------

    AsyncFunction("subscriptions") { () -> [[String: Any]] in
      try self.inTurn { phone in
        try phone.subscriptions.tidy()
        return try phone.subscriptions.all().map { one in
          ["id": one.id, "signIn": one.signIn, "code": one.code as Any? ?? NSNull(), "isRevoked": one.isRevoked, "isBehind": one.isBehind(now())]
        }
      }
    }.runOnQueue(PushApp.line)
    AsyncFunction("create") { (signIn: String, accounts: String) -> [String: String] in
      try self.inTurn { phone in
        // There before anything arrives: the extension cannot make it.
        _ = phone.stamp()
        let made = try phone.subscriptions.create(signIn, AccountInfo.list(accounts))
        return ["id": made.id, "p256dh": Base64Url.encode(made.keys.open), "auth": Base64Url.encode(made.keys.auth)]
      }
    }.runOnQueue(PushApp.line)
    /// The server took its proof: from here no other is kept.
    AsyncFunction("proved") { (id: String) in
      try self.inTurn { try $0.subscriptions.prove(id) }
    }.runOnQueue(PushApp.line)
    /// What is known now of the accounts of a sign-in, for what its notices say and offer.
    AsyncFunction("describe") { (signIn: String, accounts: String) in
      try self.inTurn { phone in
        let list = try AccountInfo.list(accounts)
        for one in try phone.subscriptions.all() where one.signIn == signIn { try phone.subscriptions.change(one.id) { $0.accounts = list } }
      }
    }.runOnQueue(PushApp.line)
    /// What is not read in an account, as the app knows it: the number on the icon follows it without waiting for a notice.
    AsyncFunction("unread") { (signIn: String, account: String, count: Int) in
      try self.inTurn { phone in
        for one in try phone.subscriptions.all() where one.signIn == signIn && one.account(account) != nil {
          try phone.subscriptions.change(one.id) { $0.unread[account] = max(0, count) }
        }
        PushApp.screen.number(try phone.subscriptions.unread())
      }
    }.runOnQueue(PushApp.line)
    /// The app asked the server, and the session is good.
    AsyncFunction("notRevoked") { (signIn: String) in
      try self.inTurn { phone in
        for one in try phone.subscriptions.all() where one.signIn == signIn && one.isRevoked {
          try phone.subscriptions.change(one.id) { $0.isRevoked = false }
        }
        // What was said on the screen was not true.
        phone.notices().notRevoked(signIn)
      }
    }.runOnQueue(PushApp.line)
    AsyncFunction("erase") { (id: String) -> Bool in
      try self.inTurn { phone in
        let isGone = try phone.subscriptions.erase(id)
        PushApp.screen.number((try? phone.subscriptions.unread()) ?? 0)
        return isGone
      }
    }.runOnQueue(PushApp.line)
    /// Off the screen, with nothing else touched.
    AsyncFunction("clear") { (signIn: String) in
      try self.inTurn { $0.notices().erase(signIn) }
    }.runOnQueue(PushApp.line)
    /// Everything of a sign-in: its keys, what is on the screen, and what was done and not taken yet. True when nothing is left.
    AsyncFunction("eraseSignIn") { (signIn: String) -> Bool in
      // The keys first: from then on nothing that arrives can be read. And each one, whatever became of the one before.
      let isBoxGone = PushApp.acts.eraseOf(signIn)
      guard PushApp.phone != nil else { return isBoxGone }
      return try self.inTurn { phone in
        let areKeysGone = phone.subscriptions.eraseOf(signIn)
        // Also when JavaScript does not get to say it.
        if (try? phone.subscriptions.all().isEmpty) == true { Reminder.cancel() }
        phone.notices().erase(signIn)
        PushApp.screen.number((try? phone.subscriptions.unread()) ?? 0)
        // One that the extension gave to iOS just before gets to the screen after this.
        PushApp.line.asyncAfter(deadline: .now() + 2) {
          if (try? phone.subscriptions.all().contains { $0.signIn == signIn }) == false { phone.notices().erase(signIn) }
        }
        return areKeysGone && isBoxGone
      }
    }.runOnQueue(PushApp.line)
    /// An order to erase is being written where the extension does not see it. What is left of the sign-in goes after.
    AsyncFunction("hush") { (signIn: String) in
      try self.inTurn { _ = $0.subscriptions.eraseOf(signIn) }
    }.runOnQueue(PushApp.line)
    Function("configure") { (removal: String, renewAt: Double) in
      PushApp.line.async {
        guard let phone = PushApp.phone else { return }
        let settings = PushPhone.Settings(removal: removal == "delete" ? "delete" : "archive", renewAt: renewAt > 0 ? Int64(renewAt) : nil)
        _ = try? phone.turn.take { try phone.set(settings) }
      }
    }

    /// When iOS has to say that they are about to stop, if nobody opens the app before. 0: never. Each time in the place of the last one.
    AsyncFunction("remind") { (at: Double) in
      let phone = try self.phone()
      try Reminder.set(at > 0 ? Date(timeIntervalSince1970: at / 1000) : nil, phone.turn.take { phone.notices().lapsing() })
    }.runOnQueue(PushApp.line)

    // -------------------------------------------------------------------------
    // what is done from a notice, and with it
    // -------------------------------------------------------------------------

    AsyncFunction("acts") { () -> [String] in
      try PushApp.acts.take(self).map { String(decoding: try $0.toBytes(), as: UTF8.self) }
    }.runOnQueue(PushApp.line)
    AsyncFunction("actDone") { (id: String) in try PushApp.acts.done(id) }.runOnQueue(PushApp.line)
    /// How an answer goes (MuuPushModule.kt).
    AsyncFunction("say") { (act: String, how: String) in
      try self.inTurn { phone in
        guard let one = Act.read(Data(act.utf8)), let place = Acting.place(phone, one.signIn, one.account) else { return }
        let notices = phone.notices()
        if one.verb != "reply" { return try notices.answered(place, one.id, one.emails, .actFailed) }
        if how == "waiting" { return try notices.answered(place, one.id, one.emails, .waiting) }
        try notices.answered(place, one.id, one.emails, nil)
        switch how {
        case "sent", "over": try notices.kept(place, one.id, nil)
        case "late": try notices.kept(place, one.id, .keptLate)
        case "check": try notices.kept(place, one.id, .keptCheck)
        default: try notices.kept(place, one.id, .keptFailed)
        }
      }
    }.runOnQueue(PushApp.line)
    /// There is something that its server does not have, and iOS is asked for a moment.
    Function("setWaiting") { (isWaiting: Bool) in DispatchQueue.main.async { Work.shared.isWaiting = isWaiting } }
    /// The app was asked to do what it does with nobody looking. Once.
    AsyncFunction("takeWork") { () -> Bool in Work.shared.take() }.runOnQueue(.main)
    AsyncFunction("workDone") { Work.shared.done() }.runOnQueue(.main)
    /// What a tap on a notice asks to open, once.
    Function("opening") { () -> [String: String]? in Opening.shared.take() }
    AsyncFunction("seen") { (signIn: String, account: String, ids: [String]) in
      try self.inTurn { phone in
        if let place = Acting.place(phone, signIn, account) { try phone.notices().seen(place, Set(ids)) }
      }
    }.runOnQueue(PushApp.line)
  }
}
