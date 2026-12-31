import ExpoModulesCore
import MuuDevice
import Network
import UIKit

/// The folders and the keys of the mail on the phone, for JavaScript. The rules are in folder/.
public final class MuuStoreModule: Module {
  private let folders = StorePlace.folders()
  private let files = SealedFiles(root: StorePlace.root, random: StorePlace.random)
  /// One queue for all of them: one at a time, and nobody else's waits for the Keychain.
  private let queue = DispatchQueue(label: "muu.store", qos: .userInitiated)
  private let network = NWPathMonitor()
  private let behind = TimeBehind()
  private var watching: [NSObjectProtocol] = []

  public func definition() -> ModuleDefinition {
    Name("MuuStore")
    Events("onTrimMemory")

    OnCreate {
      self.network.start(queue: DispatchQueue(label: "muu.network"))
      self.behind.start()
    }
    OnDestroy { self.network.cancel() }
    // As it leaves the screen, and when there is little: what Android asks for by itself.
    OnStartObserving {
      self.watching = [UIApplication.didReceiveMemoryWarningNotification, UIApplication.didEnterBackgroundNotification].map {
        NotificationCenter.default.addObserver(forName: $0, object: nil, queue: nil) { [weak self] _ in self?.sendEvent("onTrimMemory") }
      }
    }
    OnStopObserving {
      self.watching.forEach(NotificationCenter.default.removeObserver)
      self.watching = []
    }

    AsyncFunction("stores") { () -> [String] in try said { try self.folders.stores() } }.runOnQueue(queue)
    AsyncFunction("create") { (name: String, server: String, address: String) in
      try said { try self.folders.create(name, server, address) }
    }.runOnQueue(queue)
    AsyncFunction("open") { (name: String) -> [String: Any] in try said { opened(name, try self.folders.open(name)) } }.runOnQueue(queue)
    AsyncFunction("openAside") { (name: String) -> [String: Any] in
      try said { opened(StoreFolders.asideAt(name), try self.folders.openAside(name)) }
    }.runOnQueue(queue)
    AsyncFunction("account") { (name: String, id: String, address: String) -> [String: String] in
      try said { account(name, try self.folders.account(name, id, address)) }
    }.runOnQueue(queue)
    AsyncFunction("isWritten") { (name: String, id: String) -> Bool in try said { try self.folders.isWritten(name, id) } }.runOnQueue(queue)
    AsyncFunction("eraseCopy") { (name: String, id: String?) in
      try said { if let id { try self.folders.eraseCopy(name, id) } else { try self.folders.eraseCopies(name) } }
    }.runOnQueue(queue)

    // Not with the last room there is.
    AsyncFunction("keepReserve") { (name: String, id: String) in
      try said { if try free() > 64 * 1024 * 1024 { try self.folders.keepReserve(name, id) } }
    }.runOnQueue(queue)
    AsyncFunction("makeRoom") { (name: String?, id: String?) -> Bool in try said { try self.folders.makeRoom(name, id) } }.runOnQueue(queue)

    AsyncFunction("setAside") { (name: String, id: String?, reason: String) -> String? in
      try said { if let id { try self.folders.setAsideAccount(name, id, reason) } else { try self.folders.setAside(name, reason) } }
    }.runOnQueue(queue)
    AsyncFunction("asides") { () -> [[String: Any]] in
      try said {
        try self.folders.asides().map {
          [
            "name": $0.name, "reason": $0.reason, "store": $0.store, "since": Double($0.since), "shown": Double($0.shown),
            "days": Double($0.days), "lastDay": Double($0.lastDay), "overdue": Double($0.overdue),
          ]
        }
      }
    }.runOnQueue(queue)
    AsyncFunction("asidesOf") { (server: String, address: String) -> [String] in try said { try self.folders.asidesOf(server, address) } }
      .runOnQueue(queue)
    AsyncFunction("note") { (name: String, shown: Double, days: Double, lastDay: Double, overdue: Double) in
      try said {
        try self.folders.note(name, shown: Int64(shown), days: Int64(days), lastDay: Int64(lastDay), overdue: Int64(overdue))
      }
    }.runOnQueue(queue)

    AsyncFunction("targets") { (store: String?, server: String, address: String, others: [String]) -> [String: [String]] in
      try said {
        let targets = try self.folders.targets(store, server, address, others)
        return ["stores": targets.stores, "asides": targets.asides]
      }
    }.runOnQueue(queue)
    AsyncFunction("order") { (reason: String, stores: [String], asides: [String], server: String?, address: String?) -> String in
      try said { try self.folders.order(reason, EraseTargets(stores: stores, asides: asides), server: server, address: address) }
    }.runOnQueue(queue)
    AsyncFunction("carryOut") { (stores: [String], asides: [String]) -> Bool in
      try said { try self.folders.carryOut(EraseTargets(stores: stores, asides: asides)) }
    }.runOnQueue(queue)
    AsyncFunction("orders") { () -> [[String: Any]] in
      try said {
        try self.folders.orders().map { ["id": $0.id, "reason": $0.reason, "stores": $0.targets.stores, "asides": $0.targets.asides] }
      }
    }.runOnQueue(queue)
    AsyncFunction("finish") { (id: String) -> Bool in try said { try self.folders.finish(id) } }.runOnQueue(queue)
    AsyncFunction("forgetUnusedKeys") { () in try said { try self.folders.forgetUnusedKeys() } }.runOnQueue(queue)

    AsyncFunction("sealBlock") { (account: String, name: String, key: String, about: String, number: Int, bytes: Data, last: Bool) in
      try said { try self.files.add(account, name, unhex(key), about, number, bytes, last: last) }
    }.runOnQueue(queue)
    AsyncFunction("sealedBlocks") { (account: String, name: String) -> Int in try said { try self.files.blocks(account, name) } }
      .runOnQueue(queue)
    // As text, with one character for each byte.
    AsyncFunction("openBlock") { (account: String, name: String, key: String, about: String, number: Int) -> String in
      try said { String(data: try self.files.read(account, name, unhex(key), about, number), encoding: .isoLatin1) ?? "" }
    }.runOnQueue(queue)
    AsyncFunction("eraseSealed") { (account: String, name: String) -> Bool in try said { try self.files.erase(account, name) } }
      .runOnQueue(queue)
    AsyncFunction("sealedNames") { (account: String) -> [String] in try said { try self.files.names(account) } }.runOnQueue(queue)

    AsyncFunction("conditions") { () -> [String: Any] in
      try said { ["free": Double(try free()), "saving": ProcessInfo.processInfo.isLowPowerModeEnabled] }
    }.runOnQueue(queue)
    // Asked at each step of the rounds, that do not wait for it. Until the system says, it costs money.
    Function("isMetered") { () -> Bool in
      let path = self.network.currentPath
      return path.status != .satisfied || path.isExpensive || path.isConstrained
    }
    Function("isSmall") { () -> Bool in ProcessInfo.processInfo.physicalMemory < 3 * 1024 * 1024 * 1024 }
  }
}

/// iOS stops an app a few seconds after it leaves the screen. What somebody was writing is stored at
/// that very moment, and what is halfway gets a little longer to end.
private final class TimeBehind {
  private static let enough: TimeInterval = 10
  private var task = UIBackgroundTaskIdentifier.invalid

  func start() {
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(left), name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(self, selector: #selector(end), name: UIApplication.willEnterForegroundNotification, object: nil)
  }

  @objc private func left() {
    end()
    task = UIApplication.shared.beginBackgroundTask(withName: "muu.store") { [weak self] in self?.end() }
    let mine = task
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.enough) { [weak self] in if self?.task == mine { self?.end() } }
  }

  @objc private func end() {
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}

/// Without what is purgeable: iOS may give that, and may not.
private func free() throws -> Int {
  let place = StorePlace.root.deletingLastPathComponent()
  try FileManager.default.createDirectory(at: place, withIntermediateDirectories: true)
  return try place.resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity ?? 0
}

/// What went wrong, in words that name no file and nobody.
private func said<T>(_ work: () throws -> T) throws -> T {
  do { return try work() } catch let failure as DiskFailure {
    throw Exception(name: "StoreFailure", description: failure.reason, code: "ERR_STORE")
  } catch let failure as KeyFailure {
    throw Exception(name: "StoreFailure", description: failure == .missing ? "The key is not there" : "The key did not seal this", code: "ERR_STORE_KEY")
  } catch { throw Exception(name: "StoreFailure", description: "The phone could not do it (\((error as NSError).code))", code: "ERR_STORE") }
}

private func opened(_ store: String, _ found: OpenedFolder) -> [String: Any] {
  switch found {
  case .absent: return ["status": "absent"]
  case .lost: return ["status": "lost"]
  case .erasing: return ["status": "erasing"]
  case .open(let keys):
    return ["status": "open", "server": keys.server, "address": keys.address, "accounts": keys.accounts.map { account(store, $0) }]
  }
}

private func account(_ store: String, _ keys: AccountKeys) -> [String: String] {
  [
    "id": keys.id, "address": keys.address,
    "folder": StorePlace.root.appendingPathComponent(store).appendingPathComponent(StoreFolders.folderOf(keys.id)).path,
    "mail": StoreFolders.hex(keys.mail), "own": StoreFolders.hex(keys.own), "files": StoreFolders.hex(keys.files),
  ]
}

private func unhex(_ text: String) throws -> Data {
  guard let key = StoreFolders.bytes(ofHex: text) else { throw DiskFailure("Not a key") }
  return key
}
