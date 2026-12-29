import Foundation

/// The look at the server inside this app, every `OwnServerCare.look` seconds. It asks over one connection as long as each answer is good:
/// a server that ends closes it, so the next look is a new connection, as after every look that was not good. The certificate is judged
/// (`OwnServerPin`) when a connection is made; so what it is judged by, and the address, are read for each look, and a change begins anew.
@MainActor
public final class OwnServerLook {
  private struct Asked: Equatable {
    let relay: RelayOrigin
    let home: String
    let own: RelayOrigin?
    let certificate: Data?
  }
  /// A server that takes no new connections may still answer on an old one.
  static let renewed: TimeInterval = 60
  private var kept: (session: URLSession, asked: Asked, since: TimeInterval)?

  public init() {}

  public func answers(_ relay: RelayOrigin) async -> Bool {
    let home = OwnServerPin.home
    let asked = Asked(relay: relay, home: home, own: OwnServerPin.origin(home: home), certificate: OwnServerPin.certificate(home: home))
    var ask = URLRequest(url: relay.url.appending(path: "healthz"), cachePolicy: .reloadIgnoringLocalCacheData)
    ask.timeoutInterval = OwnServerCare.wait
    let good =
      if let (body, answer) = try? await session(for: asked).data(for: ask), let status = (answer as? HTTPURLResponse)?.statusCode {
        RelayHealth.ok(status: status, body: body)
      } else { false }
    if !good { end() }
    return good
  }

  private func session(for asked: Asked) -> URLSession {
    let now = ProcessInfo.processInfo.systemUptime
    if let kept, kept.asked == asked, now - kept.since < Self.renewed { return kept.session }
    end()
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    let session = URLSession(configuration: config, delegate: OwnServerPin.Delegate(), delegateQueue: nil)
    kept = (session, asked, now)
    return session
  }

  private func end() {
    kept?.session.finishTasksAndInvalidate()
    kept = nil
  }
}
