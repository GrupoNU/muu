internal import Expo
import ExpoModulesCore
import UIKit

/// What a server says does not end on the disk by itself. Expo's own session keeps answers in the
/// system's cache, that is not encrypted, and cookies, that go to a backup: neither would go with an
/// order to erase. Muu's server asks for no copy of anything, and another one, or a machine in front
/// of it, may not.
///
/// Before any JavaScript, because the session is made with the first request and stays.
public final class NetworkStart: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication, willFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    ExpoFetchCustomExtension.setCustomURLSessionConfigurationProvider { PrivateNetwork.settings() }
    // For whoever does not ask for these settings: the picture of a company, that React Native brings.
    HTTPCookieStorage.shared.cookieAcceptPolicy = .never
    return true
  }
}
