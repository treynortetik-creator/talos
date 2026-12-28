import Foundation
import TalosDesktopCore

/// A check has a fresh ID so a reply from before a quit, move or name change never starts a pairing.
/// Only the real-click button supplies a name. No URL, command or port from the user goes into Serve.
struct MacPhone: Decodable, Sendable {
  enum State: String, Decodable { case checking, missing, login, certificates, changed, ready, busy, on, failed }
  enum Action: Sendable { case check, enable(String), off }

  let state: State
  var id: String?
  var name: String?
  var port: Int?

  static func enabled(home: String) -> Bool {
    !home.isEmpty && FileManager.default.fileExists(atPath: home + "/own-server/phone-allowed")
  }

  static func ask(_ action: Action, home: String) async -> Self {
    let failed = Self(state: .failed)
    guard !Task.isCancelled, !home.isEmpty else { return failed }
    let dir = URL(fileURLWithPath: home).appending(path: "own-server")
    let allowed = dir.appending(path: "phone-allowed")
    let id = UUID().uuidString
    do {
      switch action {
      case .check: break
      case .enable(let name):
        guard valid(name), !OwnServerPin.left(home: home) else { return failed }
        try Data(name.utf8).write(to: allowed, options: .atomic)
      case .off:
        if enabled(home: home) { try FileManager.default.removeItem(at: allowed) }
      }
      try Data(id.utf8).write(to: dir.appending(path: "phone-check"), options: .atomic)
      for _ in 0..<120 {
        try await Task.sleep(for: .milliseconds(250))
        guard let data = try? Data(contentsOf: dir.appending(path: "phone-state")),
          let reply = try? JSONDecoder().decode(Self.self, from: data), reply.id == id
        else { continue }
        guard let port = reply.port, OwnServerPin.origin(home: home)?.port == port else { return failed }
        if let name = reply.name, !valid(name) { return failed }
        return reply
      }
    } catch {}
    return failed
  }

  private static func valid(_ name: String) -> Bool {
    name.wholeMatch(of: /[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net/) != nil
  }

  /// PairingSession has already checked the link against the pinned server. Keep its code, fingerprint and name intact.
  func phoneLink(_ link: String) -> String? {
    guard state == .on, let name, Self.valid(name), let port, OwnServerPin.origin()?.port == port,
      let path = link.range(of: "/enroll#"), link[..<path.lowerBound] == "https://127.0.0.1:\(port)"
    else { return nil }
    return "https://\(name):8444" + link[path.lowerBound...]
  }
}
