import UIKit

/// Another app, that shares words and files as any does. `ShareTest` uses it with the real share sheet.
final class Sharer: UIViewController {
  private var what: [Any] {
    let folder = FileManager.default.temporaryDirectory
    let note = folder.appendingPathComponent("Zanahorias.txt")
    try? Data("Zanahorias, tomates y un sobre".utf8).write(to: note)
    let picture = UIGraphicsImageRenderer(size: CGSize(width: 300, height: 200)).pngData { context in
      UIColor.orange.setFill()
      context.fill(CGRect(x: 0, y: 0, width: 300, height: 200))
    }
    let photo = folder.appendingPathComponent("Huerta.png")
    try? picture.write(to: photo)
    return ["Lo de la huerta", URL(string: "https://example.com/huerta")!, note, photo]
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    let button = UIButton(type: .system, primaryAction: UIAction(title: "Share this") { [weak self] _ in self?.share() })
    button.frame = CGRect(x: 40, y: 200, width: 240, height: 60)
    view.addSubview(button)
  }

  private func share() {
    let sheet = UIActivityViewController(activityItems: what, applicationActivities: nil)
    sheet.popoverPresentationController?.sourceView = view
    present(sheet, animated: true)
  }
}
