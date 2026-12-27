import CryptoKit
import Darwin
import Foundation

/// This signer lives only in the Mac process. Its public record is scoped to the local listener, outside relay enrollment.
public struct LocalChatSigner: Sendable {
  private let key = P256.Signing.PrivateKey()
  /// One key for the whole app: its record holds one device, and the agent's host looks at a Stop a moment after it was signed.
  public static let app = LocalChatSigner()
  public init() {}

  public func sign(home: String, thread: String, text: String, now: Date = Date()) throws -> String {
    guard WorkerSpec.isThreadId(thread), !text.isEmpty, text.utf16.count <= 32_000 else { throw POSIXError(.EINVAL) }
    return try sign(home: home, now: now, [
      "type": "message", "thread_id": thread, "text": text, "attachments": [String](), "client_msg_id": "m_" + SystemPost.ulid(now),
    ])
  }

  /// The person's answer to a card of the small window, bound to exactly what the window showed (`LocalCard.payloadHash`).
  public func answer(home: String, card: LocalCard, yes: Bool, now: Date = Date()) throws -> String {
    try sign(home: home, now: now, [
      "type": "card.resolve", "card_id": card.id, "action": yes ? "primary" : "kill", "payload_hash": card.payloadHash,
    ])
  }

  /// Stop, for the turn the window showed.
  public func stop(home: String, thread: String, turn: String, now: Date = Date()) throws -> String {
    guard WorkerSpec.isThreadId(thread), !turn.isEmpty, turn.utf16.count <= 64 else { throw POSIXError(.EINVAL) }
    return try sign(home: home, now: now, [
      "type": "session.control", "control_id": SystemPost.ulid(now), "thread_id": thread, "action": "stop", "turn_id": turn,
    ])
  }

  private func sign(home: String, now: Date, _ fields: [String: Any]) throws -> String {
    let device = DeviceKeys.deviceId(of: key.publicKey)
    let point = key.publicKey.x963Representation
    let jwk = ["kty": "EC", "crv": "P-256", "x": SystemPost.b64url(point[1..<33]), "y": SystemPost.b64url(point[33..<65])]
    let devices: [String: Any] = ["version": 1, "devices": [["id": device, "name": "Mac app", "pubkey_jwk": jwk]]]
    try AtomicFile.write(JSONSerialization.data(withJSONObject: devices), to: home + "/run/chat-device.json")
    var frame = fields
    frame["v"] = 1
    frame["device_id"] = device
    frame["id"] = SystemPost.ulid(now)
    frame["ts"] = ISOTime.string(now.timeIntervalSince1970)
    let canonical = try JCS.text(SpecJSON.parse(JSONSerialization.data(withJSONObject: frame)))
    let digest = SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
    frame["osig"] = SystemPost.b64url(try key.signature(for: Data("talos-owner/v1\n\(device)\n\(digest)".utf8)).rawRepresentation)
    return String(decoding: try JSONSerialization.data(withJSONObject: frame), as: UTF8.self)
  }
}

/// What a click on a link in the chat may do. The words of a reply are the agent's, so only a plain web page opens, in the
/// person's browser, and a file is only ever shown in Finder, never opened.
public enum LocalChatLink {
  public static func web(_ target: String) -> URL? {
    guard target.utf8.count <= 4096, let u = URL(string: target), let scheme = u.scheme?.lowercased(), scheme == "https" || scheme == "http",
      u.host?.isEmpty == false, u.user == nil, u.password == nil
    else { return nil }
    return u
  }

  /// The file a `file:///…` link or a full path names, when it is there.
  public static func file(_ target: String, exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }) -> URL? {
    let isURL = target.hasPrefix("file:///")
    let raw = isURL ? String(target.dropFirst("file://".count)) : target
    guard raw.hasPrefix("/"), !raw.hasPrefix("//"), raw.utf8.count <= 4096, !raw.utf8.contains(0) else { return nil }
    // the agent may have written the link with or without %20
    return [isURL ? raw.removingPercentEncoding : nil, raw].compactMap { $0 }.first { !$0.utf8.contains(0) && exists($0) }
      .map { URL(fileURLWithPath: $0) }
  }
}

/// HTTP over the owner's Unix socket. Paths and methods come only from the native app. No proxy, DNS or redirect.
public enum LocalChatRequest {
  public enum Route: Sendable { case page, history, message(String), card, answer(String), stop(String) }

  public static func read(home: String, route: Route) throws -> String {
    let path = home + "/run/chat.sock"
    guard path.utf8.count < 104, !path.utf8.contains(0),
      case .data(let data) = SmallFile.read(path: home + "/run/chat-token", maxBytes: 64),
      data.count == 64, data.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
    else { throw POSIXError(.EACCES) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw POSIXError(.EIO) }
    defer { Darwin.close(fd) }
    var timeout = timeval(tv_sec: 8, tv_usec: 0)
    var on: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    for option in [SO_RCVTIMEO, SO_SNDTIMEO] {
      setsockopt(fd, SOL_SOCKET, option, &timeout, socklen_t(MemoryLayout<timeval>.size))
    }
    var addr = ScreenSocket.address(path)
    let connected = withUnsafePointer(to: &addr) { p in
      p.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    var uid: uid_t = 0, gid: gid_t = 0
    guard connected == 0, getpeereid(fd, &uid, &gid) == 0, uid == getuid() else { throw POSIXError(.ECONNREFUSED) }
    let target: String, body: String
    switch route {
    case .page: target = "GET /"; body = ""
    case .history: target = "GET /history"; body = ""
    case .message(let frame): target = "POST /message"; body = frame
    case .card: target = "GET /card?asks=1"; body = ""
    case .answer(let frame): target = "POST /card"; body = frame
    case .stop(let frame): target = "POST /stop"; body = frame
    }
    let request = "\(target) HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer \(String(decoding: data, as: UTF8.self))\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)"
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
    try handle.write(contentsOf: Data(request.utf8))
    var answer = Data()
    while let part = try handle.read(upToCount: 32 * 1024), !part.isEmpty {
      answer.append(part)
      guard answer.count <= 12 * 1024 * 1024 else { throw POSIXError(.EFBIG) }
    }
    guard let split = answer.range(of: Data("\r\n\r\n".utf8)) else { throw POSIXError(.EIO) }
    let headers = String(decoding: answer[..<split.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
    guard let status = headers.first?.split(separator: " ").dropFirst().first else { throw POSIXError(.EIO) }
    if status == "204" { return "" }
    let bodyBytes = answer[split.upperBound...]
    let length = headers.dropFirst().first { $0.lowercased().hasPrefix("content-length:") }
    guard status == "200", let length,
      Int(length.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) == bodyBytes.count
    else { throw POSIXError(.EIO) }
    return String(decoding: bodyBytes, as: UTF8.self)
  }
}
