import CryptoKit
import ExpoModulesCore
import Foundation
import Security

/// What the app needs from the phone and no JavaScript can do: a key that never
/// leaves the Secure Enclave, hashes, randomness and SRV records.
///
/// Every binary value travels as base64url without padding. What it does is in
/// device/, that knows nothing of Expo, for modules/ios-test to try.
public final class MuuDeviceModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MuuDevice")

    Function("sha256") { (text: String) in
      encode(Data(SHA256.hash(data: Data(text.utf8))))
    }

    Function("random") { (bytes: Int) throws -> String in
      var data = Data(count: bytes)
      let status = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, bytes, $0.baseAddress!) }
      guard status == errSecSuccess else { throw exception(.key("random \(status)")) }
      return encode(data)
    }

    AsyncFunction("createKey") { (name: String) throws -> [String: String] in
      try coded { described(try DeviceKeys.create(name)) }
    }

    AsyncFunction("readKey") { (name: String) throws -> [String: String]? in
      try coded { try DeviceKeys.read(name).map(described) }
    }

    AsyncFunction("sign") { (name: String, text: String) throws -> String in
      try coded { encode(try DeviceKeys.sign(name, Data(text.utf8))) }
    }

    AsyncFunction("deleteKey") { (name: String) throws in
      try coded { try DeviceKeys.delete(name) }
    }

    AsyncFunction("listKeys") { () throws -> [String] in
      try coded { try DeviceKeys.names() }
    }

    // The data of each record.
    AsyncFunction("querySrv") { (name: String, promise: Promise) in
      SrvQuery.start(name) { result in
        switch result {
        case .success(let records): promise.resolve(records.map(encode))
        case .failure(let failure): promise.reject(exception(failure))
        }
      }
    }
  }
}

private func described(_ key: DeviceKeys.Described) -> [String: String] {
  ["x": encode(key.x), "y": encode(key.y), "storage": key.storage]
}

private func exception(_ failure: DeviceFailure) -> Exception {
  Exception(name: "DeviceFailure", description: failure.reason, code: failure.code)
}

private func coded<T>(_ work: () throws -> T) throws -> T {
  do { return try work() } catch let failure as DeviceFailure { throw exception(failure) }
}

private func encode(_ data: Data) -> String {
  data.base64EncodedString()
    .replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "=", with: "")
}
