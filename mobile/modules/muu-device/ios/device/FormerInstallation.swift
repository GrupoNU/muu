import Foundation

/// iOS deletes the files of an app with it, and not what it has in the Keychain. The keys that a former
/// installation left open nothing, and go when a new one starts for the first time.
public enum FormerInstallation {
  /// Two things have to say that it is new: the setting, that goes with the app, and `folder`, where what
  /// the keys open would be. With one of them alone no key goes: a phone that nobody unlocked yet does not
  /// say what its settings are. When the disk cannot say, it throws, and the next start asks again.
  public static func forget(_ setting: String, in settings: UserDefaults, folder: URL, keys: SealingKeys) throws {
    if settings.bool(forKey: setting) { return }
    if try !PrivateFolder.exists(folder) { try keys.deleteAll() }
    settings.set(true, forKey: setting)
  }
}
