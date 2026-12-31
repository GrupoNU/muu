import UIKit
import WebKit

/// Shows the HTML of a message, written by a stranger.
///
/// It runs no JavaScript, keeps nothing and has no network: the document and its pictures are
/// handed to it by the app under a scheme that only the app answers, and everything else is
/// refused, by each of the policy, a list of rules that blocks every other address, and the
/// navigation delegate. A tap on a link comes out as `onLink` and goes nowhere here.
///
/// It knows nothing of Expo nor of React Native, so that modules/ios-test can try to break it on
/// a real WebKit. MailWebView.kt is the same for Android.
final class MailWebView: UIView {
  /// Hosts that cannot exist (RFC 2606), under a scheme that is not the web's: WebKit gives an
  /// app the requests of a scheme of its own, and never those of https.
  static let scheme = "muu-mail"
  static let documentAddress = URL(string: "muu-mail://message.invalid/")!
  static let pictures = "muu-mail://image.invalid/"
  /// What src/reader/html/ writes in the document, that is the same for both systems.
  private static let writtenPictures = "https://image.invalid/"

  /// The document says the same in a `<meta>` (src/reader/html/document.ts). As a header it also
  /// has `sandbox`, which a `<meta>` cannot: no script, no form and an origin of its own.
  static let policy =
    "default-src 'none'; img-src \(pictures); style-src 'unsafe-inline'; "
    + "form-action 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox"

  /// Taller than this, the message scrolls inside itself.
  static let mostHeight: CGFloat = 60_000
  /// How long a page may take to be made, once all of it is here.
  private static let patience: TimeInterval = 5

  /// How tall the document is, each time it changes.
  var onHeight: (CGFloat) -> Void = { _ in }
  /// A tap on a link, as the document says it. Whoever receives it decides.
  var onLink: (String) -> Void = { _ in }
  /// The message cannot be shown here: say it in text.
  var onFail: (String) -> Void = { _ in }

  /// One for each document: none finds anything of another, not even how tall it was.
  private(set) var web: WKWebView?
  private var desk: Desk?
  private var page: (document: String, pictures: MailPictures, ground: UIColor)?
  private var watching: NSKeyValueObservation?
  private var isShown = false
  private var wasBroughtBack = false
  private var tall: CGFloat = 1
  /// How small the page could be made when it was measured.
  private var least: CGFloat = 1
  private var across: CGFloat = 0
  /// How many times more it may ask for a taller view: a document as tall as its window would never end.
  private var growths = 0

  #if DEBUG
    /// Only for modules/ios-test: opens a door, to see that nothing is shown then. No release has it.
    var openForTests: (WKWebViewConfiguration) -> Void = { _ in }
  #endif

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
  }

  required init?(coder: NSCoder) { nil }

  private static func closed(_ desk: Desk) -> WKWebViewConfiguration {
    let settings = WKWebViewConfiguration()
    settings.websiteDataStore = .nonPersistent()
    settings.defaultWebpagePreferences.allowsContentJavaScript = false
    settings.defaultWebpagePreferences.preferredContentMode = .mobile
    settings.preferences.javaScriptCanOpenWindowsAutomatically = false
    settings.preferences.isElementFullscreenEnabled = false
    // Asks somebody else about the addresses it loads. It loads none.
    settings.preferences.isFraudulentWebsiteWarningEnabled = false
    settings.mediaTypesRequiringUserActionForPlayback = .all
    settings.allowsAirPlayForMediaPlayback = false
    settings.allowsPictureInPictureMediaPlayback = false
    settings.dataDetectorTypes = []
    settings.setURLSchemeHandler(desk, forURLScheme: scheme)
    if #available(iOS 17, *) {
      settings.websiteDataStore.httpCookieStore.setCookiePolicy(.disallow, completionHandler: {})
    }
    return settings
  }

  private func made(_ ground: UIColor) -> (WKWebView, Desk) {
    let desk = Desk()
    desk.owner = self
    let web = WKWebView(frame: CGRect(x: 0, y: 0, width: bounds.width, height: 1), configuration: Self.closed(desk))
    web.navigationDelegate = desk
    web.uiDelegate = desk
    web.allowsLinkPreview = false
    web.allowsBackForwardNavigationGestures = false
    web.isOpaque = false
    web.backgroundColor = ground
    web.underPageBackgroundColor = ground
    let scroll = web.scrollView
    scroll.backgroundColor = ground
    // The conversation scrolls, and this view only sideways or enlarged.
    scroll.bounces = false
    scroll.contentInsetAdjustmentBehavior = .never
    scroll.showsVerticalScrollIndicator = false
    scroll.scrollsToTop = false
    return (web, desk)
  }

  /// What should be closed and is not. Asked before each document, not assumed.
  private func openDoors(_ web: WKWebView, _ desk: Desk) -> [String] {
    let settings = web.configuration
    var open: [String] = []
    if settings.defaultWebpagePreferences.allowsContentJavaScript { open.append("javascript") }
    if settings.preferences.javaScriptCanOpenWindowsAutomatically { open.append("windows") }
    if settings.websiteDataStore.isPersistent { open.append("storage") }
    if !desk.hasRules { open.append("network") }
    if settings.urlSchemeHandler(forURLScheme: Self.scheme) !== desk { open.append("requests") }
    if !settings.userContentController.userScripts.isEmpty { open.append("scripts") }
    return open
  }

  /// Shows a document that src/reader/html/ wrote.
  func show(_ document: String, _ pictures: MailPictures, ground: UIColor) {
    page = (document, pictures, ground)
    wasBroughtBack = false
    backgroundColor = ground
    load()
  }

  /// The rules first. Without them nothing is loaded.
  private func load() {
    NetworkRules.get { [weak self] rules in
      guard let self, let page = self.page else { return }
      guard let rules else { return self.fail("rules") }
      self.takeDown()
      let (web, desk) = self.made(page.ground)
      desk.install(rules, in: web.configuration.userContentController)
      #if DEBUG
        self.openForTests(web.configuration)
      #endif
      let open = self.openDoors(web, desk)
      guard open.isEmpty else { return self.fail("open: \(open)") }
      (self.web, self.desk) = (web, desk)
      self.addSubview(web)
      self.restart()
      self.watching = web.scrollView.observe(\.contentSize) { [weak self] _, _ in self?.measure() }
      desk.expect(Self.answered(page.document), page.pictures)
      web.load(URLRequest(url: Self.documentAddress, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData))
    }
  }

  private func takeDown() {
    watching = nil
    isShown = false
    desk?.close()
    desk = nil
    web?.stopLoading()
    web?.removeFromSuperview()
    web = nil
  }

  /// The document as this system gets it: its pictures under the app's scheme, and its text as
  /// large as the person has it. The first style is ours: it goes before anything of the stranger.
  static func answered(_ document: String) -> String {
    let scale = Int(UIFontMetrics(forTextStyle: .body).scaledValue(for: 100).rounded())
    var answer = document.replacingOccurrences(of: writtenPictures, with: pictures)
    if let style = answer.range(of: "<style>") {
      answer.insert(contentsOf: "html { -webkit-text-size-adjust: \(scale)%; }", at: style.upperBound)
    }
    return answer
  }

  func close() {
    page = nil
    takeDown()
  }

  private func fail(_ reason: String) {
    close()
    onFail(reason)
  }

  // MARK: How tall it is

  override func layoutSubviews() {
    super.layoutSubviews()
    if bounds.width != across {
      across = bounds.width
      restart()
    }
  }

  /// From one point up: a page is never shorter than its window.
  private func restart() {
    tall = 1
    growths = 6
    web?.frame = CGRect(x: 0, y: 0, width: bounds.width, height: 1)
    // When it is as tall as before, WebKit does not say so again.
    guard isShown else { return }
    later { $0.measure() }
  }

  private func measure() {
    guard isShown, across > 0, let web else { return }
    let scroll = web.scrollView
    // Enlarged by the person, it is as tall as before, and scrolls.
    guard scroll.zoomScale <= scroll.minimumZoomScale + 0.01 else { return }
    // WebKit makes a wide page smaller a moment after it is there. What was measured before is of a
    // larger one, and a page does not get shorter than its window by itself.
    if tall > 1, scroll.minimumZoomScale < least - 0.01 {
      least = scroll.minimumZoomScale
      return restart()
    }
    let wanted = min(scroll.contentSize.height.rounded(.up), Self.mostHeight)
    guard wanted > tall, growths > 0 else { return }
    growths -= 1
    tall = wanted
    least = scroll.minimumZoomScale
    web.frame = CGRect(x: 0, y: 0, width: across, height: tall)
    onHeight(tall)
  }

  /// If it is still of the same document.
  private func later(_ seconds: TimeInterval = 0.4, _ work: @escaping (MailWebView) -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self, weak web] in
      if let self, let web, web === self.web { work(self) }
    }
  }

  // MARK: What the desk tells

  /// The text is there. Its pictures may take a while, and the height grows with them.
  fileprivate func committed() {
    isShown = true
    // Not now: what it measures at this moment is WebKit's own empty page. It says so when it changes.
    later { $0.measure() }
  }

  fileprivate func ended() {
    measure()
    if let web { withoutDragging(web) }
    later { $0.measure() }
    // A message with nothing in it. Not before: a slow phone has not made the page yet, and what is under
    // the message would go up, and down again under the finger of whoever was about to touch it.
    later(Self.patience) { if $0.tall == 1 { $0.onHeight(1) } }
  }

  /// Dragging a link to another app would open it there, without this one saying where it goes.
  private func withoutDragging(_ view: UIView) {
    for case let drag as UIDragInteraction in view.interactions { drag.isEnabled = false }
    view.subviews.forEach(withoutDragging)
  }

  fileprivate func handedPicture() { growths += 2 }

  /// iOS takes the renderer away when the app is behind and memory is short, and that says
  /// nothing of the message. One that brings it down does it again: then it is told.
  fileprivate func rendererGone() {
    guard page != nil else { return }
    if wasBroughtBack { return fail("renderer") }
    wasBroughtBack = true
    load()
  }
}

/// Answers the web view. Apart from it because WebKit holds on to whoever answers a scheme.
private final class Desk: NSObject, WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate {
  weak var owner: MailWebView?
  private(set) var hasRules = false
  private var document: Data?
  private var pictures: MailPictures?
  private var mayLoad = false
  private var live: Set<ObjectIdentifier> = []

  func install(_ rules: WKContentRuleList, in controller: WKUserContentController) {
    controller.removeAllContentRuleLists()
    controller.add(rules)
    hasRules = true
  }

  func expect(_ document: String, _ pictures: MailPictures) {
    self.document = Data(document.utf8)
    self.pictures = pictures
    mayLoad = true
  }

  /// Whatever its web view still says is of nobody.
  func close() {
    owner = nil
    document = nil
    pictures = nil
    mayLoad = false
  }

  // MARK: Every request of the document

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    let address = task.request.url?.absoluteString ?? ""
    if address == MailWebView.documentAddress.absoluteString, let document {
      // Once: nothing inside the document has a reason to ask for it.
      self.document = nil
      return answer(task, 200, "text/html; charset=utf-8", document, [
        "Content-Security-Policy": MailWebView.policy,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-DNS-Prefetch-Control": "off",
      ])
    }
    let number = address.hasPrefix(MailWebView.pictures) ? String(address.dropFirst(MailWebView.pictures.count)) : ""
    guard !number.isEmpty, number.allSatisfy({ $0.isASCII && $0.isNumber }), let index = Int(number), let pictures else {
      return answer(task, 403, "text/plain", Data())
    }
    let id = ObjectIdentifier(task)
    live.insert(id)
    pictures.open(index) { result in
      DispatchQueue.main.async { [weak self] in
        // A task that was stopped must not hear of us again.
        guard let self, self.live.remove(id) != nil else { return }
        switch result {
        case .success(let (data, size)):
          self.owner?.handedPicture()
          self.answer(task, 200, size.type, data)
        case .failure: self.answer(task, 403, "text/plain", Data())
        }
      }
    }
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { live.remove(ObjectIdentifier(task)) }

  private func answer(_ task: WKURLSchemeTask, _ status: Int, _ type: String, _ data: Data, _ more: [String: String] = [:]) {
    guard let address = task.request.url,
      let response = HTTPURLResponse(
        url: address, statusCode: status, httpVersion: "HTTP/1.1",
        headerFields: more.merging([
          "Content-Type": type, "Content-Length": String(data.count), "Cache-Control": "no-store",
        ]) { current, _ in current })
    else { return task.didFailWithError(URLError(.cancelled)) }
    task.didReceive(response)
    task.didReceive(data)
    task.didFinish()
  }

  // MARK: Where it goes: nowhere

  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction, preferences: WKWebpagePreferences,
    decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
  ) {
    preferences.allowsContentJavaScript = false
    let isMain = action.targetFrame?.isMainFrame ?? true
    if mayLoad, isMain, action.navigationType == .other, action.request.url == MailWebView.documentAddress {
      mayLoad = false
      return decisionHandler(.allow, preferences)
    }
    decisionHandler(.cancel, preferences)
    // Only a finger can say that somebody wanted to go.
    if action.navigationType == .linkActivated, isMain, let url = action.request.url {
      owner?.onLink(url.absoluteString)
    }
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
    decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
  ) {
    decisionHandler(response.isForMainFrame && response.response.url == MailWebView.documentAddress ? .allow : .cancel)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { owner?.committed() }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { owner?.ended() }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { owner?.rendererGone() }

  func webView(
    _ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) { completionHandler(.cancelAuthenticationChallenge, nil) }

  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? { nil }

  /// Holding a link would offer to open it, without this app saying where it goes.
  func webView(
    _ webView: WKWebView, contextMenuConfigurationForElement element: WKContextMenuElementInfo,
    completionHandler: @escaping (UIContextMenuConfiguration?) -> Void
  ) { completionHandler(UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in nil }) }

  func webView(
    _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) { decisionHandler(.deny) }
}

/// Everything but the app's own scheme is refused inside WebKit, before it is asked for. This is
/// what `blockNetworkLoads` is on Android.
enum NetworkRules {
  static let text = """
    [{"trigger": {"url-filter": ".*"}, "action": {"type": "block"}},
     {"trigger": {"url-filter": "^muu-mail://"}, "action": {"type": "ignore-previous-rules"}}]
    """
  private static var made: WKContentRuleList?
  private static var waiting: [(WKContentRuleList?) -> Void] = []

  /// On the main thread. Nil when WebKit does not take them, and then nothing is to be shown.
  static func get(_ done: @escaping (WKContentRuleList?) -> Void) {
    if let made { return done(made) }
    waiting.append(done)
    guard waiting.count == 1 else { return }
    let answer = { (rules: WKContentRuleList?) in
      made = rules
      let all = waiting
      waiting = []
      all.forEach { $0(rules) }
    }
    guard let store = WKContentRuleListStore.default() else { return answer(nil) }
    // Made each time the app starts: one left on the disk by an older version is not trusted.
    store.compileContentRuleList(forIdentifier: "muu-mail", encodedContentRuleList: text) { rules, _ in
      DispatchQueue.main.async { answer(rules) }
    }
  }
}
