import ExpoModulesCore
import UIKit

/// MailWebView as a component. It says how tall its document is, and is as tall as it is told.
/// Whatever goes wrong ends in `onFail`, and nothing is shown.
public final class MailView: ExpoView {
  let onHeight = EventDispatcher()
  let onLink = EventDispatcher()
  let onFail = EventDispatcher()

  var document = ""
  var proxy = ""
  var places: [String: String] = [:]
  var ground = UIColor.white

  private var web: MailWebView?
  private var pictures: MailPictures?
  private var shown: (document: String, proxy: String)?

  deinit {
    pictures?.close()
    web?.close()
  }

  /// After each change of properties.
  func update() {
    if document.isEmpty { return }
    if shown?.document != document || shown?.proxy != proxy {
      shown = (document, proxy)
      if MailWebView.isTooOld { return failed("old") }
      guard let folder = try? MailFiles.clear().folder else { return failed("folder") }
      pictures?.close()
      let pictures = MailPictures(folder: folder, proxy: proxy)
      self.pictures = pictures
      let web = self.web ?? made()
      web.show(document, pictures, ground: ground)
    }
    for (index, place) in places { if let index = Int(index) { pictures?.put(index, place) } }
  }

  private func made() -> MailWebView {
    let web = MailWebView(frame: bounds)
    web.onHeight = { [weak self] height in self?.onHeight(["height": height]) }
    web.onLink = { [weak self] url in self?.onLink(["url": url]) }
    web.onFail = { [weak self] reason in self?.failed(reason) }
    addSubview(web)
    self.web = web
    return web
  }

  private func failed(_ reason: String) {
    pictures?.close()
    pictures = nil
    web?.removeFromSuperview()
    web = nil
    onFail(["reason": reason])
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    web?.frame = bounds
  }
}
