import UIKit

/// A screen that opens another one, whose first field asks for the keyboard as soon as it is in a
/// window, as `autoFocus` does. For App/ControlTest.swift.
final class TwoFields: UIViewController {
  static func first() -> UIViewController {
    let start = UIViewController()
    start.view.backgroundColor = .white
    let button = UIButton(type: .system, primaryAction: UIAction(title: "Compose") { [weak start] _ in
      start?.navigationController?.pushViewController(TwoFields(), animated: true)
    })
    button.frame = CGRect(x: 100, y: 500, width: 200, height: 60)
    start.view.addSubview(button)
    return UINavigationController(rootViewController: start)
  }

  private final class Eager: UITextField {
    override func didMoveToWindow() {
      super.didMoveToWindow()
      if window != nil { becomeFirstResponder() }
    }
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .white
    let page = UIScrollView(frame: view.bounds)
    page.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(page)
    let to = Eager(frame: CGRect(x: 41, y: 60, width: 309, height: 44))
    to.keyboardType = .emailAddress
    to.autocorrectionType = .no
    to.accessibilityLabel = "To"
    let subject = UITextField(frame: CGRect(x: 16, y: 110, width: 370, height: 48))
    subject.placeholder = "Subject"
    subject.accessibilityLabel = "Subject"
    for field in [to, subject] { page.addSubview(field) }
  }
}
