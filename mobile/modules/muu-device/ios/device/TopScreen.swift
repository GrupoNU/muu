import UIKit

/// Where one of the system's own screens goes: over whatever is in front.
public enum TopScreen {
  /// React Native closes a sheet of its own at the same time as it asks for one of these, and iOS
  /// presents nothing over a screen that is leaving: then it is waited for. False when there is
  /// nowhere to present it.
  public static func present(_ screen: UIViewController, tries: Int = 30, done: @escaping (Bool) -> Void = { _ in }) {
    guard let top = front(), !top.isBeingPresented else {
      guard tries > 0 else { return done(false) }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { present(screen, tries: tries - 1, done: done) }
      return
    }
    // An iPad shows some of them as a balloon, and has to know from where.
    if let balloon = screen.popoverPresentationController {
      balloon.sourceView = top.view
      balloon.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 0, height: 0)
      balloon.permittedArrowDirections = []
    }
    top.present(screen, animated: true) { done(true) }
  }

  /// Nil while something is on its way out.
  private static func front() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    let window = scene?.windows.first { $0.isKeyWindow } ?? scene?.windows.first
    guard var top = window?.rootViewController else { return nil }
    while let next = top.presentedViewController {
      if next.isBeingDismissed { return nil }
      top = next
    }
    return top
  }
}
