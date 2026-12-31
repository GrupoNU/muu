import UIKit

/// Where one of the system's own screens goes: in a window of its own, over the app's.
///
/// React Native shows and closes its sheets when it wants to, and one of these that was over a sheet
/// goes with it, without a word to whoever was waiting for what the person chose. Here nothing of
/// the app is under it.
public enum TopScreen {
  /// `gone` is called once, when nothing of it is on the screen any more, however it left. Says
  /// false, and calls nothing, when the app has no screen now.
  @discardableResult
  public static func present(_ screen: UIViewController, gone: @escaping () -> Void = {}) -> Bool {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return false }
    let before = scene.windows.first { $0.isKeyWindow }
    let window = UIWindow(windowScene: scene)
    let floor = UIViewController()
    floor.view.backgroundColor = .clear
    window.rootViewController = floor
    window.windowLevel = .normal + 1
    window.makeKeyAndVisible()
    // An iPad shows some of them as a balloon, and has to know from where.
    if let balloon = screen.popoverPresentationController {
      balloon.sourceView = floor.view
      balloon.sourceRect = CGRect(x: floor.view.bounds.midX, y: floor.view.bounds.midY, width: 0, height: 0)
      balloon.permittedArrowDirections = []
    }
    // Those of another process take a while to be there, and until then nothing is presented.
    var isThere = false
    let patience = Date(timeIntervalSinceNow: 15)
    floor.present(screen, animated: true) { isThere = true }
    // Looked at, because there are more ways to leave than ones to be told of it.
    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { timer in
      // The keyboard would be over it. More than once: a sheet of the app that closes meanwhile
      // gives the field that was under it its keyboard back.
      for other in scene.windows where other !== window { other.endEditing(true) }
      guard floor.presentedViewController == nil, isThere || Date() > patience else { return }
      timer.invalidate()
      window.isHidden = true
      window.windowScene = nil
      before?.makeKey()
      gone()
    }
    return true
  }
}
