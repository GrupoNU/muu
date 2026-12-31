import Foundation
import Network

/// A server on this machine that only wants to know whether anybody asked it for anything.
final class Canary {
  struct Answer {
    var status = "204 No Content"
    var headers: [String] = []
    var body = Data()
  }

  private let listener: NWListener
  private let queue = DispatchQueue(label: "canary")
  private let lock = NSLock()
  private var paths: [String] = []
  private var said: (String) -> Answer = { _ in Answer() }
  private(set) var url = ""

  init() throws {
    listener = try NWListener(using: .tcp, on: .any)
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
    listener.newConnectionHandler = { [weak self] in self?.serve($0) }
    listener.start(queue: queue)
    _ = ready.wait(timeout: .now() + 10)
    url = "http://127.0.0.1:\(listener.port?.rawValue ?? 0)"
  }

  var asked: [String] { lock.withLock { paths } }
  func forget() { lock.withLock { paths = [] } }
  func answer(_ how: @escaping (String) -> Answer) { lock.withLock { said = how } }
  func stop() { listener.cancel() }

  private func serve(_ connection: NWConnection) {
    connection.start(queue: queue)
    read(connection, Data())
  }

  /// The whole request, with what it brings: one that is answered halfway counts as cut.
  private func read(_ connection: NWConnection, _ before: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, isOver, error in
      let all = before + (data ?? Data())
      guard let self, error == nil, let end = all.range(of: Data("\r\n\r\n".utf8)) else {
        if let self, error == nil, !isOver { return self.read(connection, all) }
        return connection.cancel()
      }
      let head = String(decoding: all[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
      let said = head.first { $0.lowercased().hasPrefix("content-length:") }?.split(separator: ":").last
      let size = said.flatMap { Int($0.trimmingCharacters(in: .whitespaces)) } ?? 0
      if all.count - end.upperBound < size, !isOver { return self.read(connection, all) }
      self.reply(connection, head.first?.split(separator: " ").dropFirst().first.map(String.init) ?? "")
    }
  }

  private func reply(_ connection: NWConnection, _ path: String) {
    let answer = lock.withLock { () -> Answer in
      paths.append(path)
      return said(path)
    }
    var out = Data("HTTP/1.1 \(answer.status)\r\nConnection: close\r\nContent-Length: \(answer.body.count)\r\n".utf8)
    out.append(Data(answer.headers.map { "\($0)\r\n" }.joined().utf8))
    out.append(Data("\r\n".utf8))
    out.append(answer.body)
    connection.send(content: out, completion: .contentProcessed { _ in connection.cancel() })
  }
}
