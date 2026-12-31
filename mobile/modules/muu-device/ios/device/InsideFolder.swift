import Foundation

/// A path that JavaScript names, inside one folder of ours and nowhere else.
public enum InsideFolder {
  public struct Outside: Error {}

  /// No step up, no name that is empty, and no link on the way: neither is ever ours.
  public static func at(_ path: String, in folder: URL) throws -> URL {
    let names = path.split(separator: "/", omittingEmptySubsequences: false)
    var file = folder
    for name in names {
      guard !name.isEmpty, name != ".", name != "..", !name.contains("\0") else { throw Outside() }
      file.appendPathComponent(String(name))
      guard !isLink(file) else { throw Outside() }
    }
    return file
  }

  /// Of the name itself, and not of what it points to.
  public static func isLink(_ file: URL) -> Bool {
    let type = try? FileManager.default.attributesOfItem(atPath: file.path)[.type] as? FileAttributeType
    return type == .typeSymbolicLink
  }
}
