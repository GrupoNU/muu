import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// What was asked from outside to be written, until it is in a draft. Any app of the phone can open a
/// link, and a page through the browser, so nothing in it is believed: this takes the words, no more of
/// them than fit, and JavaScript reads them (@muu/core/mail/mailto). A link brings no files. What the
/// share sheet took waits in its `Letterbox`, and is brought here with its files.
///
/// It is on the disk from the start, its words sealed as those of a draft are: the app may be closed at
/// any moment, or have no account to write with yet. The rules of Arrivals.kt.
final class Arrivals {
  /// As in src/compose/draftFiles.ts.
  private static let folder = "arrived"
  private static let about = "about"
  static let mostWaiting = Arrival.mostWaiting
  static let mostText = Arrival.mostText
  static let keptFor = Arrival.keptFor

  private let files: WritingFiles
  private let shared: (box: Letterbox, key: LatchKey)?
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

  init(_ files: WritingFiles, shared: (box: Letterbox, key: LatchKey)? = nil, now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
    self.files = files
    self.shared = shared
    self.now = now
    line.async { [self] in recover() }
    collect()
  }

  /// Told each time that something changes, whoever is there to tell.
  func onChange(_ work: @escaping () -> Void) { lock.withLock { told = work } }

  /// How many were not taken since the app was opened.
  var turnedAway: Int { lock.withLock { away } }

  /// Nothing, for a link that does something else.
  func take(_ url: URL) {
    guard url.scheme?.lowercased() == "mailto" else { return }
    var arrival = Arrival(id: UUID().uuidString.lowercased(), at: now())
    arrival.link = arrival.upTo(url.absoluteString, Self.mostText)
    let isTaken = lock.withLock { () -> Bool in
      guard waiting.count < Self.mostWaiting else {
        away += 1
        return false
      }
      waiting.append(arrival)
      return true
    }
    if isTaken { line.async { [self, arrival] in store(arrival) } }
    tell()
  }

  /// Brings what the share sheet took, while there is place for it. The app calls it each time that it is opened.
  func collect() {
    guard let (box, key) = shared else { return }
    line.async { [self] in
      // Without its half hung there, whoever shares is told to open the app, that is what somebody does then.
      try? box.open(key)
      for arrival in box.waiting(key, now()) {
        let (isNeeded, isPlace) = lock.withLock { (arrival.at > clearedAt && !waiting.contains { $0.id == arrival.id }, waiting.count < Self.mostWaiting) }
        if isNeeded {
          // It stays there until somebody writes one of those, or lets it go. Or until there is room on the phone.
          guard isPlace, bring(arrival, box, key) else { return }
        }
        box.erase(arrival.id)
      }
    }
  }

  /// Its files first, and then the word that it is here: closed in the middle, it is brought again.
  private func bring(_ shared: Arrival, _ box: Letterbox, _ key: LatchKey) -> Bool {
    var arrival = shared
    for at in arrival.files.indices {
      let path = "\(Self.folder)/\(arrival.id)/\(at)"
      arrival.files[at].path = path
      guard arrival.files[at].state == "here" else { continue }
      do { arrival.files[at].size = try files.make(path) { try box.take(arrival.id, at, key, to: $0) } } catch is Parcel.Damaged {
        arrival.files[at].state = "unreadable"
      } catch {
        _ = try? files.erase("\(Self.folder)/\(arrival.id)")
        return false
      }
    }
    lock.withLock { waiting.append(arrival) }
    store(arrival)
    tell()
    return true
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
    collect()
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
    if let (box, key) = shared { line.async { try? box.clear(key) } }
    line.async { [self] in
      erase((try? files.list(Self.folder)) ?? [])
    }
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
      guard let arrival = text.flatMap({ try? JSONDecoder().decode(Arrival.self, from: Data($0.utf8)) }), arrival.id == id, arrival.isOnTime(now())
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
