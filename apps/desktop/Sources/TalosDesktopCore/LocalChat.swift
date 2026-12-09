import CryptoKit
import Darwin
import Foundation

/// This signer lives only in the Mac process. Its public record is scoped to the local listener, outside relay enrollment.
public struct LocalChatSigner {
  private let key = P256.Signing.PrivateKey()
  public init() {}

  public func sign(home: String, thread: String, text: String, now: Date = Date()) throws -> String {
    guard WorkerSpec.isThreadId(thread), !text.isEmpty, text.utf16.count <= 32_000 else { throw POSIXError(.EINVAL) }
    let device = DeviceKeys.deviceId(of: key.publicKey)
    let point = key.publicKey.x963Representation
    let jwk = ["kty": "EC", "crv": "P-256", "x": SystemPost.b64url(point[1..<33]), "y": SystemPost.b64url(point[33..<65])]
    let devices: [String: Any] = ["version": 1, "devices": [["id": device, "name": "Mac app", "pubkey_jwk": jwk]]]
    try AtomicFile.write(JSONSerialization.data(withJSONObject: devices), to: home + "/run/chat-device.json")
    var frame: [String: Any] = [
      "v": 1, "type": "message", "thread_id": thread, "device_id": device, "text": text, "attachments": [String](),
      "client_msg_id": "m_" + SystemPost.ulid(now), "id": SystemPost.ulid(now), "ts": ISOTime.string(now.timeIntervalSince1970),
    ]
    let canonical = try JCS.text(SpecJSON.parse(JSONSerialization.data(withJSONObject: frame)))
    let digest = SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
    frame["osig"] = SystemPost.b64url(try key.signature(for: Data("talos-owner/v1\n\(device)\n\(digest)".utf8)).rawRepresentation)
    return String(decoding: try JSONSerialization.data(withJSONObject: frame), as: UTF8.self)
  }
}

/// HTTP over the owner's Unix socket. Paths and methods come only from the native app. No proxy, DNS or redirect.
public enum LocalChatRequest {
  public enum Route: Sendable { case page, history, message(String) }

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
