import Foundation

/// The phone, as whoever takes a notice needs it. Any of these may fail.
protocol Host {
  /// Puts it on the screen, or takes off what it says that is over.
  func show(_ verdict: Verdict) throws
  /// "New mail", and no more.
  func neutral() throws
  /// Runs the app when the system lets it. If it is to run already, nothing changes.
  func later() throws
}

/// What is done with each thing that arrives, one at a time. The rules of Taking.kt, but for what is
/// of iOS: nobody here can run the app at once, and what was sent to be shown is shown whatever this
/// says, so whoever calls gets the verdict back and decides what is said in its place.
struct Taking {
  let subscriptions: Subscriptions
  let host: Host
  let clock: () -> Int64
  /// Something that was done waits for the app.
  var isLeft: () -> Bool = { false }

  /// `renewAt`: when the app has to look at its subscriptions.
  @discardableResult
  func take(_ payload: Any?, isVisible: Bool, renewAt: Int64) -> Verdict {
    let verdict = (try? Incoming(subscriptions: subscriptions).read(payload, isVisible: isVisible)) ?? .neutral
    let isShown = trying { try tell(verdict, isVisible) }
    if !isShown, isVisible { trying { try host.neutral() } }
    var isRevoked = false
    if case .revoked = verdict { isRevoked = true }
    // Closed before this, it would be shown again in its own place. One that nobody saw is not
    // one that was seen; but a session that may be over is asked about in any case.
    if isShown || isRevoked { trying { try remember(verdict) } }
    trying { if try renewAt < clock() || isLeft() || isAppNeeded() { try host.later() } }
    return verdict
  }

  private func isAppNeeded() throws -> Bool { try subscriptions.all().contains { $0.isRevoked || $0.isBehind(clock()) } }

  private func tell(_ verdict: Verdict, _ isVisible: Bool) throws {
    switch verdict {
    case .nothing, .verify: return
    case .neutral: if isVisible { try host.neutral() }
    case .notNew(let of):
      let now = try subscriptions.change(of.id) { $0.repeats = min($0.repeats + 1, Subscription.mostRepeats) }
      if isVisible, now?.isBehind(clock()) == true { try host.neutral() }
    default: try host.show(verdict)
    }
  }

  private func remember(_ verdict: Verdict) throws {
    if case .notNew = verdict { return }
    guard let of = verdict.of else { return }
    try subscriptions.change(of.id) { one in
      if let seq = verdict.seq {
        one.seen = one.seen.with(seq)
        one.repeats = 0
      }
      switch verdict {
      case .mail(_, let account, let mail): if let count = mail.count { one.unread[account.id] = count }
      case .picture(_, let account, let picture):
        one.seen = one.seen.with(picture)
        if let count = picture.count { one.unread[account.id] = count }
      case .revoked: one.isRevoked = true
      case .verify(_, let code): one.code = code
      default: return
      }
    }
  }

  /// True when it was done.
  @discardableResult
  private func trying(_ work: () throws -> Void) -> Bool { (try? work()) != nil }
}
