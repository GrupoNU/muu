import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

private let hour: TimeInterval = 3600

/// The half of the letterbox that is only the app's: it has the key.
extension Letterbox {
  /// Hangs the open half, and takes away what was left unfinished.
  func open(_ key: LatchKey) throws {
    try PrivateFolder.make(root)
    let file = root.appendingPathComponent(Self.half)
    // A new installation: the Keychain kept the key of the former one, and the group goes with the app.
    if try !PrivateFolder.exists(file) { try key.delete() }
    let half = try key.half()
    if (try? Data(contentsOf: file)) != half { try PrivateFolder.write(file, half) }
    for name in try FileManager.default.contentsOfDirectory(atPath: root.path) where name.hasPrefix(Self.unfinished) {
      if age(name) > hour { try? FileManager.default.removeItem(at: root.appendingPathComponent(name)) }
    }
  }

  private func age(_ name: String) -> TimeInterval {
    let made = (try? root.appendingPathComponent(name).resourceValues(forKeys: [.creationDateKey]))?.creationDate
    return abs((made ?? .distantPast).timeIntervalSinceNow)
  }

  /// Those that wait, the oldest first. One that is too old goes. And one that cannot be read, but not at
  /// once: the phone may not be able to open anything now.
  func waiting(_ key: LatchKey, _ now: Int64) -> [Arrival] {
    ((try? folders()) ?? []).compactMap { id -> Arrival? in
      let arrival = (try? look(id, key))?.1
      if arrival?.isOnTime(now) ?? (age(id) * 1000 < Double(Arrival.keptFor)) { return arrival }
      erase(id)
      return nil
    }.sorted { $0.at < $1.at }
  }

  private func look(_ id: String, _ key: LatchKey) throws -> (Parcel, Arrival) {
    let folder = root.appendingPathComponent(id)
    guard let own = try key.open(Data(contentsOf: folder.appendingPathComponent(Self.key))), own.count == 32 else { throw Parcel.Damaged() }
    let parcel = Parcel(key: own)
    let about = try parcel.open(Self.about, Data(contentsOf: folder.appendingPathComponent(Self.about)))
    let arrival = try JSONDecoder().decode(Arrival.self, from: about)
    guard arrival.id == id else { throw Parcel.Damaged() }
    return (parcel, arrival)
  }

  /// The file number `at` of one, opened into a file that is there and empty.
  func take(_ id: String, _ at: Int, _ key: LatchKey, to: FileHandle) throws -> Int64 {
    let (parcel, _) = try look(id, key)
    let file = Darwin.open(root.appendingPathComponent(id).appendingPathComponent(String(at)).path, O_RDONLY | O_NOFOLLOW)
    guard file >= 0 else { throw DiskError() }
    let from = FileHandle(fileDescriptor: file, closeOnDealloc: true)
    defer { try? from.close() }
    return try parcel.open(String(at), from, to: to)
  }

  func erase(_ id: String) { if UUID(uuidString: id) != nil { try? FileManager.default.removeItem(at: root.appendingPathComponent(id)) } }

  /// Everything that waits, also what is being put in now. What is left of it, if anything is, nobody can open.
  func clear(_ key: LatchKey) throws {
    try key.delete()
    try? FileManager.default.removeItem(at: root)
    try open(key)
  }
}
