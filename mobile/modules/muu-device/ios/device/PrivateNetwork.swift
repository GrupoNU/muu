import Foundation

/// How this app speaks to a server: it remembers nothing between one request and the next.
public enum PrivateNetwork {
  public static func settings() -> URLSessionConfiguration {
    let settings = URLSessionConfiguration.ephemeral
    settings.urlCache = nil
    settings.requestCachePolicy = .reloadIgnoringLocalCacheData
    settings.httpCookieStorage = nil
    settings.httpShouldSetCookies = false
    settings.httpCookieAcceptPolicy = .never
    settings.urlCredentialStorage = nil
    return settings
  }
}
