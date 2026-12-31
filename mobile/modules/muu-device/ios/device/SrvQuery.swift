import Foundation
import dnssd

/// One question to the system's resolver, answered once.
final class SrvQuery {
  private static let queue = DispatchQueue(label: "muu.srv")
  private static let timeout = 6.0

  private var service: DNSServiceRef?
  private var records: [Data] = []
  private var done: ((Result<[Data], DeviceFailure>) -> Void)?

  static func start(_ name: String, done: @escaping (Result<[Data], DeviceFailure>) -> Void) {
    let query = SrvQuery()
    query.done = done
    queue.async { query.run(name) }
  }

  private func run(_ name: String) {
    // Held by the system until finish() lets go of it.
    let context = Unmanaged.passRetained(self).toOpaque()
    let status = DNSServiceQueryRecord(
      &service, kDNSServiceFlagsReturnIntermediates | kDNSServiceFlagsTimeout, 0, name,
      UInt16(kDNSServiceType_SRV), UInt16(kDNSServiceClass_IN),
      { _, flags, _, error, _, type, _, length, data, _, context in
        guard let context else { return }
        let query = Unmanaged<SrvQuery>.fromOpaque(context).takeUnretainedValue()
        if error == kDNSServiceErr_NoError, type == UInt16(kDNSServiceType_SRV), let data {
          query.records.append(Data(bytes: data, count: Int(length)))
        }
        if error != kDNSServiceErr_NoError && error != kDNSServiceErr_NoSuchRecord
          && error != kDNSServiceErr_NoSuchName {
          query.finish(.failure(.dns(error)))
        } else if flags & kDNSServiceFlagsMoreComing == 0 && (type == UInt16(kDNSServiceType_SRV) || error != 0) {
          query.finish(.success(query.records))
        }
      }, context)
    guard status == kDNSServiceErr_NoError, let service else {
      finish(.failure(.dns(status)))
      return
    }
    DNSServiceSetDispatchQueue(service, SrvQuery.queue)
    SrvQuery.queue.asyncAfter(deadline: .now() + SrvQuery.timeout) { [weak self] in
      self?.finish(.failure(.dns(Int32(kDNSServiceErr_Timeout))))
    }
  }

  private func finish(_ result: Result<[Data], DeviceFailure>) {
    guard let done else { return }
    self.done = nil
    if let service { DNSServiceRefDeallocate(service) }
    service = nil
    done(result)
    Unmanaged.passUnretained(self).release()
  }
}
