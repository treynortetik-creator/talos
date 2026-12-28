import Foundation
import os

/// The pin of the Talos server inside this app (`talos-app own-server`): on that server's address only the one certificate this Mac made for
/// it is accepted, by the windows and by the app's own requests, for every connection (a page, a fetch, a socket). Another program that takes
/// the port while the server is down is shown nothing: no sign-in, no message. The bridge's half is own-server-files.ts.
/// Every other address is left to macOS.
public enum OwnServerPin {
  private static let talosHome = OSAllocatedUnfairLock(initialState: "")
  /// The Talos home this app works with (`WebController.configure`).
  public static var home: String {
    get { talosHome.withLock { $0 } }
    set { talosHome.withLock { $0 = newValue } }
  }

  /// The address of `home`'s own server; nil when it has none.
  public static func origin(home: String = home) -> RelayOrigin? {
    guard !home.isEmpty, let text = try? String(contentsOfFile: home + "/own-server/port", encoding: .utf8),
      let port = UInt16(text.trimmingCharacters(in: .whitespacesAndNewlines)), port > 0
    else { return nil }
    return RelayOrigin("https://127.0.0.1:\(port)")
  }

  /// An address only a server inside this app has, this port or an earlier one (`isOwnAddress` in own-server-files.ts).
  public static func isOwn(_ relay: RelayOrigin) -> Bool { relay.scheme == "https" && relay.host == "127.0.0.1" && relay.port != nil }

  /// The emergency switch: `TALOS_APP_OWN_SERVER=0` in the home's bridge.env (or the environment). `ownServerSwitchedOff` in own-server-files.ts.
  public static func switchedOff(home: String, env: [String: String]) -> Bool {
    let file = try? String(contentsOfFile: home + "/bridge.env", encoding: .utf8)
    return [file.flatMap { RelayConfig.envValue("TALOS_APP_OWN_SERVER", in: $0) }, env["TALOS_APP_OWN_SERVER"]].contains("0")
  }

  /// This home left its own server for another one a while ago (own-server.ts wrote the time).
  public static func left(home: String) -> Bool { FileManager.default.fileExists(atPath: home + "/own-server/left") }

  /// The person signed this app's window out there: it takes their press again (`signedOut` in own-server-files.ts).
  public static func signedOut(home: String) -> Bool { FileManager.default.fileExists(atPath: home + "/own-server/data-signed-out") }

  /// The certificate in tls.pem, never the key beside it.
  static func certificate(home: String) -> Data? {
    guard let pem = try? String(contentsOfFile: home + "/own-server/tls.pem", encoding: .utf8),
      let from = pem.range(of: "-----BEGIN CERTIFICATE-----"),
      let to = pem.range(of: "-----END CERTIFICATE-----", range: from.upperBound..<pem.endIndex)
    else { return nil }
    return Data(base64Encoded: String(pem[from.upperBound..<to.lowerBound]), options: .ignoreUnknownCharacters)
  }

  /// Whether what answers at `host` and `port` is this Mac's own server, by the certificate it showed; nil: the address is not that server's.
  static func accepts(home: String, host: String, port: Int, shown: Data?) -> Bool? {
    guard let own = origin(home: home), own.matches(scheme: "https", host: host, port: port) else { return nil }
    guard let shown, let made = certificate(home: home) else { return false }
    return shown == made
  }

  public static func answer(_ c: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    let space = c.protectionSpace
    guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust else {
      return (.performDefaultHandling, nil)
    }
    let shown = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first.map { SecCertificateCopyData($0) as Data }
    switch accepts(home: home, host: space.host, port: space.port, shown: shown) {
    case nil: return (.performDefaultHandling, nil)
    case true?: return (.useCredential, URLCredential(trust: trust))
    case false?: return (.cancelAuthenticationChallenge, nil)
    }
  }

  /// For the app's own requests to the server.
  public final class Delegate: NSObject, URLSessionDelegate, Sendable {
    public func urlSession(
      _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
      completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
      let (what, credential) = OwnServerPin.answer(challenge)
      completionHandler(what, credential)
    }
  }
}
