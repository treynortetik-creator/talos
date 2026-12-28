import Foundation

/// The lines between the app and `talos-app enroll-own-window`: one JSON object per line, at most 8 KB. The reader is
/// strict: a line that is too long, is not one object, or holds a kind or a field it should not, is no line at all, and
/// the attempt ends on it.
public enum OwnWindowProtocol {
  public static let maxLineBytes = 8 * 1024
  /// The name the program gives this window's device.
  public static let deviceName = "Mac app"
  static let stopLine = #"{"t":"stop"}"#
  /// The reasons the program may name after `manual`. Only these words are ever logged.
  public static let knownReasons: Set<String> = [
    "relay", "bridge", "devices", "pending", "used", "line", "closed", "stopped",
    "timeout", "registration", "device", "withdrawn", "internal",
  ]

  static func registeredLine(_ ok: Bool) -> String {
    ok ? #"{"t":"registered","ok":true}"# : #"{"t":"registered","ok":false}"#
  }

  public static func parse(_ line: Data) -> OwnWindowLine? {
    guard line.count <= maxLineBytes, let any = try? JSONSerialization.jsonObject(with: line),
      let m = any as? [String: Any],
      let kind = m["t"] as? String
    else { return nil }
    switch kind {
    case "ready":
      guard let origin = text(m["origin"]) else { return nil }
      if has(m, ["t", "origin"]) { return .ready(origin: origin) }
      if has(m, ["t", "origin", "moved"]) { return again(m["moved"]).map { .ready(origin: origin, moved: $0) } }
      guard has(m, ["t", "origin", "again"]), let again = again(m["again"]) else { return nil }
      return .ready(origin: origin, again: again)
    case "register": return register(m).map(OwnWindowLine.register)
    case "pinned": return has(m, ["t"]) ? .pinned : nil
    case "unknown": return has(m, ["t"]) ? .unknown : nil
    case "manual":
      guard has(m, ["t", "why"]), let why = m["why"] as? String else { return nil }
      return .manual(why: why)
    default: return nil
    }
  }

  private static func again(_ v: Any?) -> OwnWindowAgain? {
    guard let a = v as? [String: Any], has(a, ["id", "nonce", "code_id"]), let id = text(a["id"]), isDeviceId(id),
      let nonce = text(a["nonce"]), isCoordinate(nonce), let code = text(a["code_id"]), code.utf8.count == 16,
      code.allSatisfy(\.isHexDigit)
    else { return nil }
    return OwnWindowAgain(id: id, nonce: nonce, codeId: code)
  }

  private static func register(_ m: [String: Any]) -> OwnWindowRegister? {
    guard has(m, ["t", "device_id", "session", "device"]), let id = text(m["device_id"]), isDeviceId(id),
      let session = m["session"] as? [String: Any], has(session, ["code_auth"]),
      let sessionAuth = text(session["code_auth"]),
      let outer = m["device"] as? [String: Any], has(outer, ["device", "binding", "code_auth"]),
      let binding = text(outer["binding"]), let deviceAuth = text(outer["code_auth"]),
      let inner = outer["device"] as? [String: Any], has(inner, ["id", "name", "pubkey_jwk"]),
      inner["id"] as? String == id, inner["name"] as? String == deviceName,
      let jwk = inner["pubkey_jwk"] as? [String: Any], has(jwk, ["kty", "crv", "x", "y"]),
      jwk["kty"] as? String == "EC", jwk["crv"] as? String == "P-256",
      let x = text(jwk["x"]), isCoordinate(x), let y = text(jwk["y"]), isCoordinate(y)
    else { return nil }
    return OwnWindowRegister(
      deviceId: id, sessionCodeAuth: sessionAuth, x: x, y: y, binding: binding, deviceCodeAuth: deviceAuth)
  }

  private static func has(_ m: [String: Any], _ keys: Set<String>) -> Bool { Set(m.keys) == keys }

  private static func text(_ v: Any?) -> String? {
    guard let s = v as? String, !s.isEmpty else { return nil }
    return s
  }

  static func isCoordinate(_ s: String) -> Bool { isBase64url(s, 43) }
  public static func isSignature(_ s: String) -> Bool { isBase64url(s, 86) }

  private static func isBase64url(_ s: String, _ count: Int) -> Bool {
    s.utf8.count == count && s.utf8.allSatisfy { c in
      (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 45 || c == 95
    }
  }

  static func isDeviceId(_ s: String) -> Bool {
    s.utf8.count == 22 && s.hasPrefix("d_")
      && s.utf8.dropFirst(2).allSatisfy { c in (c >= 97 && c <= 122) || (c >= 50 && c <= 55) }
  }
}

public enum OwnWindowLine: Equatable, Sendable {
  /// `again`: the server lost its data and hears of the window this Mac trusts already, which signs for it with the key it has.
  /// `moved`: the server took another port; the window that signs with the key it had at the old one too is no new device.
  case ready(origin: String, again: OwnWindowAgain? = nil, moved: OwnWindowAgain? = nil)
  case register(OwnWindowRegister)
  case pinned
  case unknown
  case manual(why: String)

  /// What may be logged of a line: its kind, and a reason only when it is one of the known words.
  public var logText: String {
    switch self {
    case .ready: return "ready"
    case .register: return "register"
    case .pinned: return "pinned"
    case .unknown: return "unknown"
    case .manual(let why): return "manual " + (OwnWindowProtocol.knownReasons.contains(why) ? why : "other")
    }
  }
}

/// The device that is to sign, and what it signs with the key it has (`device-proof.ts`).
public struct OwnWindowAgain: Equatable, Sendable {
  public let id: String
  public let nonce: String
  public let codeId: String
}

/// The two requests' bodies, as the program made them.
public struct OwnWindowRegister: Equatable, Sendable {
  public let deviceId: String
  public let sessionCodeAuth: String
  public let x: String
  public let y: String
  public let binding: String
  public let deviceCodeAuth: String

  public var sessionBody: [String: Any] { ["code_auth": sessionCodeAuth] }
  public var deviceBody: [String: Any] {
    let jwk: [String: Any] = ["kty": "EC", "crv": "P-256", "x": x, "y": y]
    let device: [String: Any] = ["id": deviceId, "name": OwnWindowProtocol.deviceName, "pubkey_jwk": jwk]
    return ["device": device, "binding": binding, "code_auth": deviceCodeAuth]
  }
}

/// The public half of the key the window made. The check on the letters is what lets `line` be written by hand.
public struct OwnWindowKey: Equatable, Sendable {
  public let x: String
  public let y: String
  public let deviceId: String
  /// Only for `OwnWindowAgain`: proof that the window holds the key.
  public let sig: String?
  /// Proof that this window held the key of the device it was at the server's old port.
  public var was: String?

  public init?(x: String, y: String, deviceId: String, sig: String? = nil) {
    guard OwnWindowProtocol.isCoordinate(x), OwnWindowProtocol.isCoordinate(y), OwnWindowProtocol.isDeviceId(deviceId),
      sig.map(OwnWindowProtocol.isSignature) ?? true
    else { return nil }
    self.x = x
    self.y = y
    self.deviceId = deviceId
    self.sig = sig
  }

  var line: String {
    let signed = sig.map { #","sig":"\#($0)""# } ?? was.map { #","was":"\#($0)""# } ?? ""
    return #"{"t":"key","jwk":{"kty":"EC","crv":"P-256","x":""# + x + #"","y":""# + y + #""}"# + signed + "}"
  }
}

/// The program's output as lines. One that is too long comes out as nil.
public struct OwnWindowLineBuffer: Sendable {
  private var rest = Data()
  public init() {}

  public mutating func take(_ chunk: Data) -> [Data?] {
    rest.append(chunk)
    var out: [Data?] = []
    while let end = rest.firstIndex(of: 10) {
      let line = Data(rest[rest.startIndex..<end])
      out.append(line.count > OwnWindowProtocol.maxLineBytes ? nil : line)
      rest = Data(rest[rest.index(after: end)...])
    }
    if rest.count > OwnWindowProtocol.maxLineBytes {
      out.append(nil)
      rest = Data()
    }
    return out
  }
}

extension RelayOrigin {
  /// The origin as a page's `self.origin` and the program's `ready` spell it: no slash, no default port.
  public var originText: String { "\(scheme)://\(host)" + (port.map { ":\($0)" } ?? "") }
}
