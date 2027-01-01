import Foundation

/// What went wrong, for JavaScript to tell one from another. Never says a key nor a name.
struct DeviceFailure: Error {
  let code: String
  let reason: String

  static let missing = DeviceFailure(code: "ERR_KEY_MISSING", reason: "There is no such key on this phone")

  static func key(_ detail: String) -> DeviceFailure {
    DeviceFailure(code: "ERR_KEY", reason: "The key could not be used: \(detail)")
  }

  static func dns(_ status: Int32) -> DeviceFailure {
    DeviceFailure(code: "ERR_DNS", reason: "The system could not ask (\(status))")
  }
}
