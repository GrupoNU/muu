import Foundation

private let mostEmails = 40
private let mostId = 255

/// A mail, as a notice tells it. `from` and `subject` are nil when the server does not send them.
struct MailItem: Equatable {
  let id: String
  let threadId: String
  var mailboxIds: [String] = []
  var receivedAt: String?
  var from: String?
  var subject: String?

  /// The server says who and what about nobody: only how many (docs/specs/L2-push.md §6.8).
  var isRedacted: Bool { from == nil && subject == nil }

  var at: Int64 { receivedAt.flatMap(Instant.micros) ?? 0 }

  /// Goes with the notice on the screen, and with what is done from it.
  var fields: [String: Any] {
    var all: [String: Any] = ["id": id, "threadId": threadId, "mailboxIds": mailboxIds]
    if let receivedAt { all["receivedAt"] = receivedAt }
    if let from { all["from"] = from }
    if let subject { all["subject"] = subject }
    return all
  }

  static func read(_ value: Any) -> MailItem? {
    guard let fields = value as? [String: Any], let id = name(fields["id"]) else { return nil }
    return MailItem(
      id: id, threadId: name(fields["threadId"]) ?? id, mailboxIds: fields["mailboxIds"] as? [String] ?? [],
      receivedAt: fields["receivedAt"] as? String, from: fields["from"] as? String, subject: fields["subject"] as? String)
  }
}

/// How many are not read, and which of those that were told still count.
struct Picture: Equatable {
  let account: String
  let count: Int?
  let at: Int64
  let live: Set<String>?
}

/// What was inside a notice. The account is what the server says, and whoever takes it looks at it.
enum Notice: Equatable {
  struct Mail: Equatable {
    let account: String
    let seq: Int64?
    let emails: [MailItem]
    let omitted: Int
    let count: Int?
    let isReturned: Bool
  }

  case verification(code: String)
  case mail(Mail)
  case count(Picture)
  case sendFailed(account: String, seq: Int64?)
  case deviceAdded(account: String, seq: Int64?)
  /// A hint, and not an order: the app asks its server (§6.5).
  case sessionRevoked(seq: Int64?)
  /// Of a server newer than this app.
  case unknown(seq: Int64?)

  /// Which one of its subscription it is, if it says so.
  var seq: Int64? {
    switch self {
    case .mail(let mail): return mail.seq
    case .sendFailed(_, let seq), .deviceAdded(_, let seq), .sessionRevoked(let seq), .unknown(let seq): return seq
    case .verification, .count: return nil
    }
  }

  static func read(_ plain: Data) -> Notice {
    guard let json = (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any] else { return .unknown(seq: nil) }
    let account = name(json["accountId"])
    let seq = (json["muu:seq"] as? NSNumber)?.int64Value
    return known(json, account, seq.flatMap { $0 > 0 ? $0 : nil }) ?? .unknown(seq: seq.flatMap { $0 > 0 ? $0 : nil })
  }

  private static func known(_ json: [String: Any], _ account: String?, _ seq: Int64?) -> Notice? {
    switch json["@type"] as? String {
    case "PushVerification": return (json["verificationCode"] as? String).map { .verification(code: $0) }
    case "EmailPush": return account.map { .mail(readMail(json, $0, seq, false)) }
    case "EmailCount": return account.flatMap { readPicture(json, $0) }.map { .count($0) }
    case "MuuNotice":
      switch json["kind"] as? String {
      case "session.revoked": return .sessionRevoked(seq: seq)
      case "mail.returned": return account.map { .mail(readMail(json, $0, seq, true)) }
      case "send.failed": return account.map { .sendFailed(account: $0, seq: seq) }
      case "device.added": return account.map { .deviceAdded(account: $0, seq: seq) }
      default: return nil
      }
    default: return nil
    }
  }

  private static func readMail(_ json: [String: Any], _ account: String, _ seq: Int64?, _ isReturned: Bool) -> Mail {
    let list = (json["emails"] as? [Any] ?? []).prefix(mostEmails)
    let omitted = (json["muu:omitted"] as? NSNumber)?.int32Value ?? 0
    return Mail(
      account: account, seq: seq, emails: list.compactMap(readEmail), omitted: max(0, Int(omitted)),
      count: readCount(json["emailCount"] as? [String: Any]), isReturned: isReturned)
  }

  private static func readEmail(_ value: Any) -> MailItem? {
    guard let json = value as? [String: Any], let id = name(json["id"]) else { return nil }
    let folders = (json["mailboxIds"] as? [String: Any] ?? [:]).filter { $0.value as? Bool == true }
    let sender = (json["from"] as? [Any])?.first as? [String: Any]
    let isNamed = json["from"] != nil && !(json["from"] is NSNull)
    return MailItem(
      id: id, threadId: name(json["threadId"]) ?? id, mailboxIds: folders.keys.sorted(), receivedAt: json["receivedAt"] as? String,
      from: isNamed ? Words.sender(sender?["name"] as? String, sender?["email"] as? String) : nil,
      subject: json["subject"] == nil ? nil : Words.line(json["subject"] as? String))
  }

  private static func readPicture(_ json: [String: Any], _ account: String) -> Picture? {
    guard let at = (json["updated"] as? String).flatMap(Instant.micros) else { return nil }
    let live = json["muu:live"] as? [Any]
    // Without the list, or with one that is cut, nobody knows which ones left.
    let isWhole = live != nil && json["muu:liveTruncated"] as? Bool == false
    return Picture(account: account, count: readCount(json), at: at, live: isWhole ? Set(live!.compactMap { $0 as? String }) : nil)
  }

  private static func readCount(_ json: [String: Any]?) -> Int? {
    guard let count = (json?["count"] as? NSNumber)?.int32Value, count >= 0 else { return nil }
    return Int(count)
  }
}

private func name(_ value: Any?) -> String? {
  guard let text = value as? String, (1...mostId).contains(text.utf16.count) else { return nil }
  return text
}

/// The dates of JMAP, in UTC, to the millionth: the system's own reader stops at the thousandth.
enum Instant {
  static func micros(_ text: String) -> Int64? {
    let all = Array(text.utf8)
    guard all.count >= 20, all.last == UInt8(ascii: "Z") else { return nil }
    func number(_ from: Int, _ count: Int) -> Int64? {
      var value: Int64 = 0
      for byte in all[from..<from + count] {
        guard (0x30...0x39).contains(byte) else { return nil }
        value = value * 10 + Int64(byte - 0x30)
      }
      return value
    }
    for (at, mark) in [(4, "-"), (7, "-"), (10, "T"), (13, ":"), (16, ":")] where all[at] != mark.utf8.first { return nil }
    guard let year = number(0, 4), let month = number(5, 2), let day = number(8, 2), let hour = number(11, 2), let minute = number(14, 2),
      let second = number(17, 2), (1...12).contains(month), (1...31).contains(day), hour <= 23, minute <= 59, second <= 60
    else { return nil }
    var part: Int64 = 0
    if all.count > 20 {
      let digits = all.count - 21
      guard all[19] == UInt8(ascii: "."), (1...9).contains(digits), number(20, digits) != nil, let first = number(20, min(digits, 6)) else { return nil }
      part = (digits..<max(digits, 6)).reduce(first) { value, _ in value * 10 }
    }
    return ((days(year, month, day) * 24 + hour) * 60 + minute) * 60_000_000 + second * 1_000_000 + part
  }

  /// Days since 1970, by the count of eras of 400 years. No year before 0 is written here.
  private static func days(_ year: Int64, _ month: Int64, _ day: Int64) -> Int64 {
    let y = month <= 2 ? year - 1 : year
    let era = (y >= 0 ? y : y - 399) / 400
    let ofEra = y - era * 400
    let ofYear = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
    return era * 146_097 + ofEra * 365 + ofEra / 4 - ofEra / 100 + ofYear - 719_468
  }
}
