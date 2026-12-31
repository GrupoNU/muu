import Foundation

/// The keys of one account's files, and whose they are.
struct AccountKeys: Equatable {
  let id: String
  let address: String
  let mail: Data
  let own: Data
  let files: Data
}

/// What the file `keys` of a store says when it is open. It names its owner for the day when the
/// record of the sign-in is not there. Byte by byte as Keys.kt writes it.
struct StoreKeys: Equatable {
  static let size = 32
  private static let version: UInt8 = 1
  private static let mostAccounts = 1000

  let server: String
  let address: String
  var accounts: [AccountKeys] = []

  func account(_ id: String) -> AccountKeys? { accounts.first { $0.id == id } }
  func with(_ account: AccountKeys) -> StoreKeys {
    StoreKeys(server: server, address: address, accounts: accounts.filter { $0.id != account.id } + [account])
  }
  func without(_ id: String) -> StoreKeys {
    StoreKeys(server: server, address: address, accounts: accounts.filter { $0.id != id })
  }

  func toBytes() throws -> Data {
    var out = Data([Self.version])
    func put(_ text: String) throws {
      let bytes = Data(text.utf8)
      guard bytes.count <= 0xFFFF else { throw DiskFailure("Too long to be written") }
      out.append(contentsOf: [UInt8(bytes.count >> 8), UInt8(bytes.count & 0xFF)])
      out.append(bytes)
    }
    try put(server)
    try put(address)
    out.append(contentsOf: [24, 16, 8, 0].map { UInt8(accounts.count >> $0 & 0xFF) })
    for account in accounts {
      try put(account.id)
      try put(account.address)
      for key in [account.mail, account.own, account.files] { out.append(key) }
    }
    return out
  }

  /// Throws for what this version cannot read: a newer app wrote it. It is not a reason to lose anything.
  static func read(_ bytes: Data) throws -> StoreKeys {
    var rest = bytes[...]
    func take(_ count: Int) throws -> Data {
      guard rest.count >= count else { throw DiskFailure("Keys that end too early") }
      defer { rest = rest.dropFirst(count) }
      return Data(rest.prefix(count))
    }
    func number(_ count: Int) throws -> Int { try take(count).reduce(0) { $0 << 8 | Int($1) } }
    func text() throws -> String {
      guard let text = String(data: try take(try number(2)), encoding: .utf8) else { throw DiskFailure("Keys that make no sense") }
      return text
    }
    let version = try number(1)
    guard version == Int(Self.version) else { throw DiskFailure("Keys of version \(version)") }
    let (server, address, count) = (try text(), try text(), try number(4))
    guard count <= mostAccounts else { throw DiskFailure("Keys that make no sense") }
    let accounts = try (0..<count).map { _ in
      AccountKeys(id: try text(), address: try text(), mail: try take(size), own: try take(size), files: try take(size))
    }
    return StoreKeys(server: server, address: address, accounts: accounts)
  }
}
