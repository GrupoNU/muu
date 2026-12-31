import UIKit

/// Sends a file as it is read, never the whole of it in memory. It keeps no cookie and no cache, and
/// goes nowhere the server may send it.
final class Uploads: NSObject, URLSessionDataDelegate {
  struct Answer {
    let status: Int
    let headers: [String: String]
    let body: String
  }

  /// No answer of the server to an upload is longer.
  private static let mostAnswer = 64 * 1024

  private final class One {
    let id: String
    let task: URLSessionUploadTask
    let done: (Result<Answer, WritingFailure>) -> Void
    let size: Int64
    var told: Int64 = 0
    var body = Data()
    var behind = UIBackgroundTaskIdentifier.invalid

    init(_ id: String, _ task: URLSessionUploadTask, _ size: Int64, _ done: @escaping (Result<Answer, WritingFailure>) -> Void) {
      (self.id, self.task, self.size, self.done) = (id, task, size, done)
    }
  }

  private let onProgress: (String, Int64) -> Void
  private let lock = NSLock()
  private var running: [Int: One] = [:]
  private lazy var session: URLSession = {
    let settings = URLSessionConfiguration.ephemeral
    settings.httpShouldSetCookies = false
    settings.httpCookieAcceptPolicy = .never
    settings.httpCookieStorage = nil
    settings.urlCache = nil
    settings.urlCredentialStorage = nil
    settings.timeoutIntervalForRequest = 60
    return URLSession(configuration: settings, delegate: self, delegateQueue: nil)
  }()

  init(onProgress: @escaping (String, Int64) -> Void) { self.onProgress = onProgress }

  func start(_ id: String, _ file: URL, _ url: String, _ headers: [String: String], _ done: @escaping (Result<Answer, WritingFailure>) -> Void) {
    guard let size = (try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])).flatMap({ $0.isRegularFile == true ? $0.fileSize : nil })
    else { return done(.failure(.noFile)) }
    guard let address = URL(string: url) else { return done(.failure(Self.unreachable)) }
    var request = URLRequest(url: address)
    request.httpMethod = "POST"
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    let task = session.uploadTask(with: request, fromFile: file)
    let one = One(id, task, Int64(size), done)
    lock.withLock { running[task.taskIdentifier] = one }
    // Somebody who leaves the app while it goes up has half a minute more.
    DispatchQueue.main.async { [weak self] in
      one.behind = UIApplication.shared.beginBackgroundTask(withName: "muu.upload") { self?.letGo(one) }
      if self?.find(task) == nil { self?.letGo(one) }
    }
    task.resume()
  }

  func cancel(_ id: String) { lock.withLock { running.values.first { $0.id == id } }?.task.cancel() }

  private static let unreachable = WritingFailure("The server could not be reached", "ERR_NETWORK")

  private func find(_ task: URLSessionTask) -> One? { lock.withLock { running[task.taskIdentifier] } }

  /// On the main thread.
  private func letGo(_ one: One) {
    guard one.behind != .invalid else { return }
    UIApplication.shared.endBackgroundTask(one.behind)
    one.behind = .invalid
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData sent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
    guard let one = find(task), totalBytesSent - one.told >= one.size / 100 else { return }
    one.told = totalBytesSent
    onProgress(one.id, totalBytesSent)
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive piece: Data) {
    guard let one = find(dataTask) else { return }
    one.body.append(piece.prefix(Self.mostAnswer - one.body.count))
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let one = lock.withLock({ running.removeValue(forKey: task.taskIdentifier) }) else { return }
    DispatchQueue.main.async { self.letGo(one) }
    guard error == nil, let response = task.response as? HTTPURLResponse else { return one.done(.failure(Self.unreachable)) }
    let headers = response.allHeaderFields.reduce(into: [String: String]()) { $0["\($1.key)"] = "\($1.value)" }
    one.done(.success(Answer(status: response.statusCode, headers: headers, body: String(decoding: one.body, as: UTF8.self))))
  }
}
