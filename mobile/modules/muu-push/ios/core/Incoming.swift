import Foundation

private let version = 1

/// What there is to do with something that arrived.
enum Verdict: Equatable {
  /// It says nothing to anybody. The reason is for the tests.
  case nothing(String)
  /// Something arrived and nobody knows what: "New mail", and no more.
  case neutral
  /// Authentic, and not new: one that was sent again, or a server that counts from an earlier number. Nothing of it is shown.
  case notNew(Subscription)
  case mail(Subscription, AccountInfo, Notice.Mail)
  case picture(Subscription, AccountInfo, Picture)
  case sendFailed(Subscription, AccountInfo, seq: Int64?)
  case deviceAdded(Subscription, AccountInfo, seq: Int64?)
  /// The session may be over. The app asks its server, and this decides nothing.
  case revoked(Subscription, seq: Int64?)
  /// The server waits for this back. Never shown as anything that arrived.
  case verify(Subscription, code: String)

  /// Whose it is, by the key that opened it.
  var of: Subscription? {
    switch self {
    case .nothing, .neutral: return nil
    case .notNew(let of), .mail(let of, _, _), .picture(let of, _, _), .sendFailed(let of, _, _), .deviceAdded(let of, _, _), .revoked(let of, _),
      .verify(let of, _):
      return of
    }
  }

  var seq: Int64? {
    switch self {
    case .mail(_, _, let mail): return mail.seq
    case .sendFailed(_, _, let seq), .deviceAdded(_, _, let seq), .revoked(_, let seq): return seq
    default: return nil
    }
  }
}

/// From what Apple hands over to what is done with it (docs/specs/L2-push.md §6.9).
///
/// Nothing is believed that one of our own keys did not open, and which key did it says whose
/// it is: the account that is named inside counts only if it is one of that subscription.
struct Incoming {
  let subscriptions: Subscriptions

  /// `payload`: what the relay puts under `muu`. `isVisible`: it was sent to be shown. Then something
  /// always is. Throws when nobody can say whose it is: the phone was not unlocked since it started.
  func read(_ payload: Any?, isVisible: Bool) throws -> Verdict {
    let unread = isVisible ? Verdict.neutral : .nothing("not for us")
    guard let payload = payload as? [String: Any], payload["v"] as? Int == version,
      let body = (payload["m"] as? String).flatMap(Base64Url.decode)
    else { return unread }
    for one in try subscriptions.all() {
      if let plain = WebPush.open(body, one.keys) { return judge(one, Notice.read(plain), isVisible) }
    }
    // Of an account that is not here any more, or of one whose keys do not open now.
    return unread
  }

  private func judge(_ one: Subscription, _ notice: Notice, _ isVisible: Bool) -> Verdict {
    // The relay, or whoever is on the way, may send again what it kept.
    if let seq = notice.seq, one.seen.has(seq) { return .notNew(one) }
    func of(_ id: String, _ make: (AccountInfo) -> Verdict) -> Verdict {
      one.account(id).map(make) ?? (isVisible ? .neutral : .nothing("no such account"))
    }
    switch notice {
    case .verification(let code): return one.isProved ? .nothing("proved already") : .verify(one, code: code)
    case .sessionRevoked(let seq): return .revoked(one, seq: seq)
    case .mail(let mail): return of(mail.account) { .mail(one, $0, mail) }
    case .sendFailed(let account, let seq): return of(account) { .sendFailed(one, $0, seq: seq) }
    case .deviceAdded(let account, let seq): return of(account) { .deviceAdded(one, $0, seq: seq) }
    case .count(let picture): return one.seen.isOld(picture) ? .nothing("older") : of(picture.account) { .picture(one, $0, picture) }
    case .unknown: return isVisible ? .neutral : .nothing("unknown")
    }
  }
}
