import Foundation

/// What links from outside asked to be written, until it is in a draft. Any app of the phone can open
/// one, and a page through the browser, so nothing in it is believed: this takes the words, no more of
/// them than fit, and JavaScript reads them (@muu/core/mail/mailto). It brings no files.
///
/// It is on the disk from the start, sealed as a draft is: the app may be closed at any moment, or
/// have no account to write with yet. The rules of Arrivals.kt, that also has what the share sheet
/// brings.
final class Arrivals {
  /// As the other half writes it, for src/compose/arrivals.ts to read.
  private struct Arrival: Codable {
    let id: String
    let at: Int64
    let link: String
    var to: [String] = []
    var cc: [String] = []
    var bcc: [String] = []
    var subject = ""
    var text = ""
    var files: [String] = []
    var refused = 0
    let cut: Bool
  }

  /// As in src/compose/draftFiles.ts.
  private static let folder = "arrived"
  private static let about = "about"
  /// So many at once: whoever asks without stopping does not fill the phone.
  static let mostWaiting = 5
  static let mostText = 200_000
  /// Nobody opened it in this long: it was not wanted.
  static let keptFor: Int64 = 24 * 60 * 60 * 1000

  private let files: WritingFiles
  private let now: () -> Int64
  /// What touches the disk, one thing after another and away from the screen.
  private let line = DispatchQueue(label: "muu.arrivals", qos: .userInitiated)
  private let lock = NSLock()
  private var waiting: [Arrival] = []
  /// What came until then goes, but these, also what was not read from the disk yet.
  private var clearedAt: Int64 = 0
  private var spared: Set<String> = []
  private var away = 0
  private var told: () -> Void = {}

  init(_ files: WritingFiles, now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
    self.files = files
    self.now = now
    line.async { [self] in recover() }
  }

  /// Told each time that something changes, whoever is there to tell.
  func onChange(_ work: @escaping () -> Void) { lock.withLock { told = work } }

  /// How many were not taken since the app was opened.
  var turnedAway: Int { lock.withLock { away } }

  /// Nothing, for a link that does something else.
  func take(_ url: URL) {
    guard url.scheme?.lowercased() == "mailto" else { return }
    let link = url.absoluteString
    let taken = String(decoding: Array(link.utf16.prefix(Self.mostText)), as: UTF16.self)
    let arrival = Arrival(id: UUID().uuidString.lowercased(), at: now(), link: taken, cut: link.utf16.count > Self.mostText)
    let isTaken = lock.withLock { () -> Bool in
      guard waiting.count < Self.mostWaiting else {
        away += 1
        return false
      }
      waiting.append(arrival)
      return true
    }
    if isTaken { line.async { [self] in store(arrival) } }
    tell()
  }

  func list() -> String {
    let all = lock.withLock { waiting }
    return (try? JSONEncoder().encode(all)).map { String(decoding: $0, as: UTF8.self) } ?? "[]"
  }

  /// It is a draft, or nobody wants it. Nothing of it stays here.
  func close(_ id: String) {
    let isHere = lock.withLock { () -> Bool in
      guard let at = waiting.firstIndex(where: { $0.id == id }) else { return false }
      waiting.remove(at: at)
      return true
    }
    guard isHere else { return }
    line.async { [self] in erase([id]) }
    tell()
  }

  /// All of them, but these.
  func clear(_ but: [String]) {
    lock.withLock {
      clearedAt = now()
      spared = Set(but)
      waiting.removeAll { !spared.contains($0.id) }
    }
    // The line reads what was on the disk before it comes to this.
    line.async { [self] in erase((try? files.list(Self.folder)) ?? []) }
    tell()
  }

  /// When everything that was asked of the disk is done.
  func settled() { line.sync {} }

  private func tell() { lock.withLock { told }() }

  private func isWaiting(_ id: String) -> Bool { lock.withLock { waiting.contains { $0.id == id } } }

  private func erase(_ ids: [String]) {
    for id in ids where !isWaiting(id) { _ = try? files.erase("\(Self.folder)/\(id)") }
    // With the last one goes the key. Nobody comes in meanwhile.
    lock.withLock { if waiting.isEmpty { _ = try? files.erase(Self.folder) } }
  }

  private func store(_ arrival: Arrival) {
    guard isWaiting(arrival.id), let bytes = try? JSONEncoder().encode(arrival) else { return }
    // Without room it is still in memory, and may get to be a draft.
    try? files.seal("\(Self.folder)/\(arrival.id)/\(Self.about)", String(decoding: bytes, as: UTF8.self))
  }

  /// What was here when the app was closed.
  private func recover() {
    var found: [Arrival] = []
    for id in (try? files.list(Self.folder)) ?? [] where !isWaiting(id) {
      let path = "\(Self.folder)/\(id)"
      let text = try? files.unseal("\(path)/\(Self.about)")
      guard let arrival = text.flatMap({ try? JSONDecoder().decode(Arrival.self, from: Data($0.utf8)) }), arrival.id == id,
        (0...Self.keptFor).contains(now() - arrival.at)
      else {
        _ = try? files.erase(path)
        continue
      }
      found.append(arrival)
    }
    let gone = lock.withLock { () -> [String] in
      let old = found.sorted { $0.at < $1.at }
      let kept = old.filter { $0.at > clearedAt || spared.contains($0.id) }
      waiting = kept + waiting
      return old.map(\.id).filter { id in !kept.contains { $0.id == id } }
    }
    erase(gone)
    tell()
  }
}
