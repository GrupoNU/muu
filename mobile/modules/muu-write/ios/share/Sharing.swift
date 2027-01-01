import Foundation
import UniformTypeIdentifiers

/// From what another app shares to the letterbox of the app, one thing after another: what it lends may be
/// larger than the memory that iOS gives to this.
///
/// Nothing is believed of it: no more of each thing than fits, whatever it says that it has, and no file
/// that is already ours (door/Request.kt).
final class Sharing {
  struct Left: Error {}

  private let box: Letterbox
  private let now: () -> Int64
  /// Folders whose files nobody else can lend: this program reads them by itself, so another app could
  /// name one and have it sent.
  private let ours: [URL]
  private let lock = NSLock()
  private var isOver = false

  init(_ box: Letterbox, ours: [URL] = Sharing.ours, now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
    self.box = box
    self.ours = ours
    self.now = now
  }

  static var ours: [URL] {
    [URL(fileURLWithPath: NSHomeDirectory()), Bundle.main.bundleURL, Letterbox.here?.root.deletingLastPathComponent()].compactMap { $0 }
  }

  /// The person does not want it any more.
  func leave() { lock.withLock { isOver = true } }
  private var isLeft: Bool { lock.withLock { isOver } }

  /// Waits for the other app, that answers when it wants: not on the thread of the screen. True when
  /// everything was taken.
  func take(_ items: [NSExtensionItem]) throws -> Bool {
    let making = try box.begin()
    do {
      var arrival = Arrival(id: making.id, at: now())
      let providers = items.flatMap { $0.attachments ?? [] }
      var texts = items.compactMap { $0.attributedContentText?.string }
      var files: [(NSItemProvider, UTType)] = []
      for provider in providers {
        if let type = Self.fileType(provider) { files.append((provider, type)) } else if let text = text(provider) {
          if text.lowercased().hasPrefix("mailto:"), arrival.link.isEmpty { arrival.link = arrival.upTo(text, Arrival.mostText) } else { texts.append(text) }
        } else { arrival.refused += 1 }
        if isLeft { throw Left() }
      }
      arrival.subject = arrival.upTo(items.compactMap { $0.attributedTitle?.string }.first ?? "", Arrival.mostLine)
      // Some apps say the same twice.
      var said: [String] = []
      for text in texts where !text.isEmpty && !said.contains(text) { said.append(text) }
      arrival.text = arrival.upTo(said.joined(separator: "\n"), Arrival.mostText)
      arrival.refused += max(0, files.count - Arrival.mostFiles)
      var rest = Arrival.mostBytes
      for (at, (provider, type)) in files.prefix(Arrival.mostFiles).enumerated() {
        let file = copy(provider, type, at, making, rest)
        if file.state == "here" { rest -= file.size }
        arrival.files.append(file)
        if isLeft { throw Left() }
      }
      try making.end(arrival)
      return arrival.refused == 0 && !arrival.cut && arrival.files.allSatisfy { $0.state == "here" }
    } catch {
      making.leave()
      throw error
    }
  }

  /// Of what is a file. Nil for words and addresses, that go in the text.
  static func fileType(_ provider: NSItemProvider) -> UTType? {
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
    let real = types.first { $0 != .fileURL && $0.conforms(to: .data) && !$0.conforms(to: .url) }
    if types.contains(.fileURL) { return real ?? .data }
    guard let real else { return nil }
    return real.conforms(to: .text) && provider.suggestedName == nil || types.contains { $0.conforms(to: .url) } ? nil : real
  }

  private func text(_ provider: NSItemProvider) -> String? {
    if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
      let found: URL?? = waiting { done in Self.address(provider, .url, done) }
      if let found, let found, !found.isFileURL { return found.absoluteString }
    }
    for type in [UTType.plainText, .text] where provider.hasItemConformingToTypeIdentifier(type.identifier) {
      let found: String?? = waiting { done in
        provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { value, _ in
          switch value {
          case let text as String: done(text)
          case let text as NSAttributedString: done(text.string)
          case let bytes as Data: done(String(data: bytes, encoding: .utf8))
          default: done(nil)
          }
        }
      }
      if let found, let found { return found }
    }
    return nil
  }

  /// It is lent for as long as `loadFileRepresentation` waits for its answer, and copied meanwhile.
  private func copy(_ provider: NSItemProvider, _ type: UTType, _ at: Int, _ making: Letterbox.Making, _ most: Int64) -> Arrival.File {
    let nobody = Arrival.File(state: "unreadable", name: name(provider), type: type.preferredMIMEType ?? "application/octet-stream", size: -1, path: "")
    let found: Arrival.File?
    if provider.registeredTypeIdentifiers.contains(type.identifier) {
      // The other app reads it, and iOS brings a copy: it can only be of what that app may read.
      found = waiting { done in
        _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in done(url.map { self.take($0, nobody, at, making, most) } ?? nobody) }
      }
    } else {
      // Only where it is, and it is this program that reads it.
      found = waiting { done in
        Self.address(provider, .fileURL) { url in
          guard let url, url.isFileURL, !self.isOurs(url) else { return done(nobody) }
          done(self.take(url, nobody, at, making, most))
        }
      }
    }
    var file = found ?? nobody
    file.name = String(file.name.prefix(1000))
    return file
  }

  private func take(_ url: URL, _ about: Arrival.File, _ at: Int, _ making: Letterbox.Making, _ most: Int64) -> Arrival.File {
    var file = about
    let isLent = url.startAccessingSecurityScopedResource()
    defer { if isLent { url.stopAccessingSecurityScopedResource() } }
    file.name = Self.named(about.name, url)
    let open = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW)
    guard open >= 0 else { return file }
    let from = FileHandle(fileDescriptor: open, closeOnDealloc: true)
    defer { try? from.close() }
    var found = stat()
    // A folder that looks like a file, as some apps have, is none.
    guard fstat(open, &found) == 0, found.st_mode & S_IFMT == S_IFREG else { return file }
    do {
      file.size = try making.add(at, from, most: most, room: box.room)
      file.state = "here"
    } catch is Parcel.TooLarge { file.state = "tooLarge" } catch is Parcel.NoRoom { file.state = "noRoom" } catch {}
    return file
  }

  private func isOurs(_ url: URL) -> Bool {
    let path = url.resolvingSymlinksInPath().path + "/"
    return ours.contains { path.hasPrefix($0.resolvingSymlinksInPath().path + "/") }
  }

  /// The one that was suggested, or the one that it has where it is: the copy that iOS brings may be called "PDF document".
  private func name(_ provider: NSItemProvider) -> String {
    if let name = provider.suggestedName, !name.isEmpty { return name }
    guard provider.registeredTypeIdentifiers.contains(UTType.fileURL.identifier) else { return "" }
    let found: String? = waiting { done in Self.address(provider, .fileURL) { done($0?.lastPathComponent ?? "") } }
    return found ?? ""
  }

  /// By the system's own reader of addresses: what an app lends may be one, or a list with one in it.
  private static func address(_ provider: NSItemProvider, _ type: UTType, _ done: @escaping (URL?) -> Void) {
    provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { value, _ in
      if let url = value as? URL { return done(url) }
      guard provider.canLoadObject(ofClass: URL.self) else { return done(nil) }
      _ = provider.loadObject(ofClass: URL.self) { url, _ in done(url) }
    }
  }

  /// With the ending that it has where it is, when the name that was suggested has none.
  private static func named(_ suggested: String, _ url: URL) -> String {
    if suggested.isEmpty { return url.lastPathComponent }
    return (suggested as NSString).pathExtension.isEmpty && !url.pathExtension.isEmpty ? "\(suggested).\(url.pathExtension)" : suggested
  }

  /// Waits for an app that may never answer. Then, or when the person leaves, it is as if it had said no.
  private func waiting<T>(_ ask: (@escaping (T) -> Void) -> Void) -> T? {
    let (answered, answer) = (DispatchSemaphore(value: 0), Answer<T>())
    ask { said in
      answer.set(said)
      answered.signal()
    }
    let end = Date().addingTimeInterval(300)
    while answered.wait(timeout: .now() + 0.2) == .timedOut, !isLeft, Date() < end {}
    return answer.get()
  }

  private final class Answer<T> {
    private let lock = NSLock()
    private var value: T?
    func set(_ said: T) { lock.withLock { value = said } }
    func get() -> T? { lock.withLock { value } }
  }
}
