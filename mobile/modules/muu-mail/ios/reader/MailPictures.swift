import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// The pictures of one document. The document asks for them by number, at once; the app says
/// later where each one is, and the question waits.
///
/// There are two places: a file in `folder`, for the pictures the message brought, and an
/// address that starts with `proxy`, the image proxy of the account's own server. The app itself
/// could not have one taken from anywhere else. The rules of MailImages.kt.
final class MailPictures {
  enum Failure: Error { case none, notAPicture, tooLarge, tooMuch, closed, refused(Int) }

  /// As the server's own limit (internal/jmaphttp/imgproxy.go), and all the ones of a message together.
  static let mostBytes = 10 << 20
  static let mostBytesOfMessage = 60 << 20
  static let patience: TimeInterval = 30

  typealias Answer = (Result<(Data, PictureSize), Error>) -> Void

  /// Fewer than the six at once the server gives an account, on every message together.
  private static let downloads: OperationQueue = {
    let queue = OperationQueue()
    queue.name = "muu.pictures"
    queue.maxConcurrentOperationCount = 4
    queue.qualityOfService = .userInitiated
    return queue
  }()

  private let folder: URL
  private let proxy: String
  /// Everything below is only touched on it.
  private let queue = DispatchQueue(label: "muu.pictures.places")
  private var places: [Int: String] = [:]
  private var waiting: [Int: [Answer]] = [:]
  private var isClosed = false
  private var bytes = 0
  private var pixels = 0
  private var running: [ObjectIdentifier: PictureDownload] = [:]

  init(folder: URL, proxy: String) {
    self.folder = folder
    self.proxy = proxy
  }

  /// An address of the proxy, a path inside the folder, or nothing: there is no such picture.
  func put(_ index: Int, _ place: String) {
    queue.async { [self] in
      guard places[index] == nil else { return }
      places[index] = place
      for answer in waiting.removeValue(forKey: index) ?? [] { find(place, answer) }
    }
  }

  func close() {
    queue.async { [self] in
      isClosed = true
      let left = waiting.values.flatMap { $0 }
      waiting = [:]
      for answer in left { answer(.failure(Failure.closed)) }
      for download in running.values { download.cancel() }
    }
  }

  /// Answers once, on any thread, and never when it is closed before knowing.
  func open(_ index: Int, _ answer: @escaping Answer) {
    queue.async { [self] in
      if isClosed { return answer(.failure(Failure.closed)) }
      if let place = places[index] { return find(place, answer) }
      waiting[index, default: []].append(answer)
      queue.asyncAfter(deadline: .now() + Self.patience) { [weak self] in
        for answer in self?.waiting.removeValue(forKey: index) ?? [] { answer(.failure(Failure.none)) }
      }
    }
  }

  private func find(_ place: String, _ answer: @escaping Answer) {
    if isClosed { return answer(.failure(Failure.closed)) }
    if place.isEmpty { return answer(.failure(Failure.none)) }
    if !proxy.isEmpty, place.hasPrefix(proxy) {
      guard let address = URL(string: place) else { return answer(.failure(Failure.none)) }
      return download(address, answer)
    }
    answer(Result {
      let file = try InsideFolder.at(place, in: folder)
      let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
      // Looked at before it is taken into memory.
      try take(&bytes, size, Self.mostBytesOfMessage)
      return try measured(Data(contentsOf: file))
    })
  }

  private func download(_ address: URL, _ answer: @escaping Answer) {
    Self.downloads.addOperation { [self] in
      let one = PictureDownload(address) { [self] count in queue.sync { (try? take(&bytes, count, Self.mostBytesOfMessage)) != nil } }
      let isWanted = queue.sync { () -> Bool in
        if isClosed { return false }
        running[ObjectIdentifier(one)] = one
        return true
      }
      let result = isWanted ? one.run() : .failure(Failure.closed)
      queue.async { [self] in
        running[ObjectIdentifier(one)] = nil
        answer(result.flatMap { data in Result { try measured(data) } })
      }
    }
  }

  /// The picture, if drawing it is within reason.
  private func measured(_ data: Data) throws -> (Data, PictureSize) {
    guard let size = PictureSize.of(data) else { throw Failure.notAPicture }
    guard size.pixels <= PictureSize.most else { throw Failure.tooLarge }
    try take(&pixels, size.pixels, PictureSize.mostOfMessage)
    return (data, size)
  }

  /// A smaller one may still fit after one that does not.
  private func take(_ from: inout Int, _ amount: Int, _ limit: Int) throws {
    guard from + amount <= limit else { throw Failure.tooMuch }
    from += amount
  }
}

/// One picture from the proxy, in memory and nowhere else. It keeps no cookie, no cache and no
/// password, and goes nowhere the proxy may send it.
private final class PictureDownload: NSObject, URLSessionDataDelegate {
  private static let types: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp"]

  private let address: URL
  /// False when the message already has as much as it may.
  private let take: (Int) -> Bool
  private let done = DispatchSemaphore(value: 0)
  private let lock = NSLock()
  private var isCancelled = false
  private var task: URLSessionDataTask?
  private var data = Data()
  private var status = 0
  private var failure: Error?

  init(_ address: URL, take: @escaping (Int) -> Bool) {
    self.address = address
    self.take = take
  }

  func cancel() {
    lock.withLock {
      isCancelled = true
      task?.cancel()
    }
  }

  /// Blocks the thread it is called on.
  func run() -> Result<Data, Error> {
    let settings = URLSessionConfiguration.ephemeral
    settings.httpShouldSetCookies = false
    settings.httpCookieAcceptPolicy = .never
    settings.httpCookieStorage = nil
    settings.urlCache = nil
    settings.urlCredentialStorage = nil
    settings.timeoutIntervalForRequest = 20
    settings.timeoutIntervalForResource = 60
    settings.httpAdditionalHeaders = ["User-Agent": "Muu"]
    let session = URLSession(configuration: settings, delegate: self, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    for attempt in 0...3 {
      (data, status, failure) = (Data(), 0, nil)
      let isWanted = lock.withLock { () -> Bool in
        if isCancelled { return false }
        task = session.dataTask(with: address)
        task?.resume()
        return true
      }
      if !isWanted { return .failure(MailPictures.Failure.closed) }
      done.wait()
      // The server is busy with other pictures of ours.
      if status == 503, attempt < 3 {
        Thread.sleep(forTimeInterval: 1.5 * Double(attempt + 1))
        continue
      }
      if let failure { return .failure(failure) }
      return .success(data)
    }
    return .failure(MailPictures.Failure.refused(status))
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard status == 200, Self.types.contains(response.mimeType?.lowercased() ?? "") else {
      failure = MailPictures.Failure.refused(status)
      return completionHandler(.cancel)
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive piece: Data) {
    if failure != nil { return }
    guard data.count + piece.count <= MailPictures.mostBytes, take(piece.count) else {
      failure = MailPictures.Failure.tooMuch
      data = Data()
      return dataTask.cancel()
    }
    data.append(piece)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if failure == nil { failure = error }
    done.signal()
  }
}
