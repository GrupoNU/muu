import ExpoModulesCore
import MuuDevice
import UIKit

enum StorePlace {
  /// In the app's own container, and not in the one it shares with an extension: iOS closes an app
  /// that is suspended with a lock on a file of a shared one.
  static let root: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("mail", isDirectory: true)

  static let keys = "muu.store"

  static func random(_ count: Int) -> Data {
    var bytes = Data(count: count)
    let status = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }
    // Without it a key would be zeros.
    precondition(status == errSecSuccess, "The phone gives no random bytes")
    return bytes
  }

  static func folders() -> StoreFolders {
    StoreFolders(PhoneDisk(root), SealingKeys(keys), random: random) { Int64(Date().timeIntervalSince1970 * 1000) }
  }
}

/// Finishes what an order to erase left halfway, when the process starts and before anything else of
/// the app, whoever started it: a tap, a notice or the system. It obeys orders that are written down,
/// and decides nothing.
///
/// And takes the keys that a former installation left: iOS deletes the files of an app with it, and
/// not what it has in the Keychain. There is no writing left that they could open.
public final class StoreStart: ExpoAppDelegateSubscriber {
  private static let installed = "muu.store.installed"

  public func application(
    _ application: UIApplication, willFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    do {
      try forgetFormerInstallation()
      // Nearly always there is nothing, and it is one question to the disk.
      try StorePlace.folders().carryOutAll()
    } catch {
      // The app tries again, and says it when it cannot. Without the reason's own words: they may name files.
      NSLog("MuuStore: an order to erase could not be finished yet")
    }
    return true
  }

  /// Only without a folder: a phone that nobody unlocked yet does not say what its settings are, and
  /// that is no reason to throw a key away.
  private func forgetFormerInstallation() throws {
    if UserDefaults.standard.bool(forKey: Self.installed) { return }
    if try !PhoneDisk(StorePlace.root).exists("") {
      try SealingKeys(StorePlace.keys).deleteAll()
    }
    UserDefaults.standard.set(true, forKey: Self.installed)
  }
}
