import UIKit

/// The share sheet of Muu, over whatever app shared. It is a program apart, without JavaScript and without
/// anybody's account: it takes things in, sealed, and says so. The message is written in the app, where
/// the person sees all of it before it goes anywhere.
///
/// It does not open the app: iOS gives an extension of this kind no way to, and the ones that there are
/// around that are not for a published app.
@objc(ShareController)
final class ShareController: UIViewController {
  private let card = UIStackView()
  private let titleLabel = UILabel()
  private let bodyLabel = UILabel()
  private let wheel = UIActivityIndicatorView(style: .medium)
  private let button = UIButton(type: .system)
  private var sharing: Sharing?
  private var isOver = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    titleLabel.font = .preferredFont(forTextStyle: .headline)
    titleLabel.accessibilityTraits = .header
    bodyLabel.font = .preferredFont(forTextStyle: .body)
    bodyLabel.textColor = .secondaryLabel
    for label in [titleLabel, bodyLabel] {
      label.numberOfLines = 0
      label.textAlignment = .center
      label.adjustsFontForContentSizeCategory = true
    }
    button.titleLabel?.font = .preferredFont(forTextStyle: .headline)
    button.titleLabel?.adjustsFontForContentSizeCategory = true
    button.addAction(UIAction { [weak self] _ in self?.leave() }, for: .touchUpInside)
    card.axis = .vertical
    card.spacing = 14
    card.alignment = .center
    for one in [wheel, titleLabel, bodyLabel, button] { card.addArrangedSubview(one) }
    card.translatesAutoresizingMaskIntoConstraints = false
    let scroll = UIScrollView()
    scroll.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(scroll)
    scroll.addSubview(card)
    let guide = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      scroll.topAnchor.constraint(equalTo: guide.topAnchor), scroll.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
      scroll.leadingAnchor.constraint(equalTo: guide.leadingAnchor), scroll.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
      card.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 32),
      card.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
      card.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 24),
      card.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -24),
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 48), button.widthAnchor.constraint(greaterThanOrEqualToConstant: 120),
    ])
    wheel.startAnimating()
    show(.bringing, nil, .cancel)
    begin()
  }

  private func begin() {
    let items = (extensionContext?.inputItems ?? []).compactMap { $0 as? NSExtensionItem }
    guard let box = Letterbox.here else { return end(.failed, .failedBody) }
    let sharing = Sharing(box)
    self.sharing = sharing
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let result = Result { try sharing.take(items) }
      DispatchQueue.main.async {
        switch result {
        case .success(let isWhole): self?.end(.kept, .keptBody, isWhole ? nil : .some)
        case .failure(is Sharing.Left): break
        case .failure(is Letterbox.Full): self?.end(.full, .fullBody)
        case .failure(is Letterbox.Closed): self?.end(.closed, .closedBody)
        case .failure: self?.end(.failed, .failedBody)
        }
      }
    }
  }

  private func end(_ title: ShareSay, _ body: ShareSay, _ more: ShareSay? = nil) {
    isOver = true
    wheel.stopAnimating()
    show(title, [body, more].compactMap { $0?.text }.joined(separator: "\n\n"), .done)
    UIAccessibility.post(notification: .screenChanged, argument: titleLabel)
  }

  private func show(_ title: ShareSay, _ body: String?, _ action: ShareSay) {
    titleLabel.text = title.text
    bodyLabel.text = body
    bodyLabel.isHidden = body == nil
    button.setTitle(action.text, for: .normal)
  }

  private func leave() {
    if isOver { return extensionContext?.completeRequest(returningItems: nil) ?? () }
    sharing?.leave()
    extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
  }
}
