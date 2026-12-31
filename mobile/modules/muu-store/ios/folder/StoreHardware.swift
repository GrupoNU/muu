import Foundation

#if canImport(MuuDevice)
  import MuuDevice
#endif

/// The keys the phone keeps. Anything it throws that is not a `KeyFailure` means that nobody knows,
/// and passes (Keys.kt, `Hardware`).
protocol StoreHardware: AnyObject {
  func names() throws -> [String]
  /// Throws when the phone cannot say.
  func has(_ name: String) throws -> Bool
  func create(_ name: String) throws
  func delete(_ name: String) throws
  func seal(_ name: String, _ plain: Data, _ about: String) throws -> Data
  func open(_ name: String, _ sealed: Data, _ about: String) throws -> Data
  /// For a second look.
  func again()
}

/// One key for each store. `StoreStart` erases what a new installation finds of a former one.
extension SealingKeys: StoreHardware {
  func again() {}
}
