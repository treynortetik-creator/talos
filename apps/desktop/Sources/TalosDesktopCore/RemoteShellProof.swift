import CryptoKit
import Foundation

/// The remote shell's socket (`run/shell.sock`, docs/SECURITY.md remote terminal): what the Mac app checks ITSELF before it starts a shell
/// and before it writes a byte into one. The bridge hands over the owner's signed `term.open` and `term.input` frames as the relay delivered
/// them; this file never trusts that the bridge checked them. Everything here is pure (no socket, no pty), so every refusal is a unit test.
///
/// The signature is the one every owner proof uses: `OwnerSignature.check` over the JCS form of the frame without `osig` and `relay`, against
/// a device pinned and not revoked in devices.json (`DeviceKeys.pinnedKey`). What it is not: a wall against something that can write
/// devices.json (the same limit as `RestartProofCheck`).
public enum RemoteShellProof {
  /// A signed frame older than this, or this far ahead, is refused (`TERM_OPEN_MAX_AGE_MS`, `TERM_INPUT_MAX_AGE_MS`).
  public static let maxAgeMs: Double = 2 * 60_000
  /// A signed frame is a few hundred bytes (an input one a little under 2 KiB); anything bigger is not one.
  public static let maxFrameBytes = 8 * 1024
  public static let maxInputBytes = 1024

  /// The check that failed. Never carries key, signature or typed-text material.
  public enum Refusal: String, Error, Equatable, Sendable {
    /// Not exactly the frame's fields, or a value of the wrong kind.
    case shape
    /// Not a device paired and not revoked in devices.json, or the key is not that id's.
    case device
    case signature
    /// Not a `tier: shell` open with no target.
    case tier
    /// The frame is for another shell.
    case term
    /// Signed by a device other than the one that opened this shell.
    case signer
    /// Older than `maxAgeMs`, or further ahead.
    case time
    /// The frame's id was seen before.
    case replay
    /// Not the next `n`.
    case order
  }

  public struct Open: Equatable, Sendable {
    public var deviceId: String
    public var termId: String
    public var frameId: String
    public var cols: Int
    public var rows: Int
  }

  public struct Input: Equatable, Sendable {
    public var frameId: String
    public var n: Int
    public var bytes: [UInt8]
  }

  private static let ulid = try! NSRegularExpression(pattern: "^[0-9A-HJKMNP-TV-Z]{26}$")
  private static let termId = try! NSRegularExpression(pattern: "^tm_[0-9A-HJKMNP-TV-Z]{26}$")

  /// The fields no signature covers, the same three `packages/protocol/src/owner-sig.ts` leaves out of the signing input: the signature itself,
  /// the relay's own `relay` and an old app's `stepup_token`. Both frames are checked as the bridge re-serialised them: parsed, then written
  /// in canonical (JCS) form, never over the bytes as they arrived.
  private static let unsigned: Set<String> = ["osig", "relay", "stepup_token"]

  private static func matches(_ r: NSRegularExpression, _ s: String) -> Bool {
    r.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
  }

  /// `term.open` as the relay delivered it: tier `shell`, no `target`, a fresh id, a time near ours, the owner's signature. `isSeen` is the
  /// persistent seen-id store; this does not record the id (the caller records it once it has decided to start).
  public static func verifyOpen(
    _ signed: Data, nowMs: Double, pinnedKey: (String) -> P256.Signing.PublicKey?, isSeen: (String) -> Bool
  ) -> Result<Open, Refusal> {
    let keys: Set<String> = ["v", "id", "ts", "type", "term_id", "tier", "cols", "rows", "device_id", "osig"]
    switch frame(signed, type: "term.open", keys: keys, pinnedKey: pinnedKey) {
    case .failure(let r): return .failure(r)
    case .success(let f):
      guard f.o["tier"] as? String == "shell" else { return .failure(.tier) }
      guard let term = f.o["term_id"] as? String, matches(termId, term), let cols = JSONValue.int(f.o["cols"]),
        let rows = JSONValue.int(f.o["rows"]), (1...1000).contains(cols), (1...1000).contains(rows)
      else { return .failure(.shape) }
      guard abs(nowMs - f.tsMs) <= maxAgeMs else { return .failure(.time) }
      guard !isSeen(f.id) else { return .failure(.replay) }
      return .success(Open(deviceId: f.deviceId, termId: term, frameId: f.id, cols: cols, rows: rows))
    }
  }

  /// `term.input` for the live shell: the same checks, plus the signer is the device that opened it, the frame is for this shell and its `n`
  /// is the very next one. The id must be one this shell has not seen (`isSeen`). Anything else writes nothing.
  public static func verifyInput(
    _ signed: Data, nowMs: Double, pinnedKey: (String) -> P256.Signing.PublicKey?, opener: String, termId want: String, last: Int,
    isSeen: (String) -> Bool
  ) -> Result<Input, Refusal> {
    let keys: Set<String> = ["v", "id", "ts", "type", "term_id", "n", "bytes_b64", "device_id", "osig"]
    switch frame(signed, type: "term.input", keys: keys, pinnedKey: pinnedKey) {
    case .failure(let r): return .failure(r)
    case .success(let f):
      guard f.deviceId == opener else { return .failure(.signer) }
      guard let term = f.o["term_id"] as? String, matches(termId, term) else { return .failure(.shape) }
      guard term == want else { return .failure(.term) }
      guard let n = JSONValue.int(f.o["n"]), n >= 1, let b64 = f.o["bytes_b64"] as? String, !b64.isEmpty, b64.utf8.count <= 1366,
        b64.utf8.allSatisfy({ $0 == 0x2D || $0 == 0x5F || ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) }),
        b64.utf8.count % 4 != 1, let raw = DeviceKeys.base64url(b64), (1...maxInputBytes).contains(raw.count)
      else { return .failure(.shape) }
      guard abs(nowMs - f.tsMs) <= maxAgeMs else { return .failure(.time) }
      guard !isSeen(f.id) else { return .failure(.replay) }
      guard n == last + 1 else { return .failure(.order) }
      return .success(Input(frameId: f.id, n: n, bytes: [UInt8](raw)))
    }
  }

  private struct Frame {
    var o: [String: Any]
    var id: String
    var deviceId: String
    var tsMs: Double
  }

  /// The shape and the owner's signature, for both frames: exactly the listed fields (and the unsigned `relay` and `stepup_token`),
  /// `v` 1, the type, an id, a time, a device and an `osig`; then the signature over the JCS bytes of what is signed.
  private static func frame(
    _ signed: Data, type: String, keys: Set<String>, pinnedKey: (String) -> P256.Signing.PublicKey?
  ) -> Result<Frame, Refusal> {
    guard signed.count <= maxFrameBytes, let o = (try? JSONSerialization.jsonObject(with: signed)) as? [String: Any],
      Set(o.keys).subtracting(["relay", "stepup_token"]) == keys, o["relay"] == nil || o["relay"] is [String: Any],
      o["stepup_token"] == nil || o["stepup_token"] is String,
      JSONValue.int(o["v"]) == 1, o["type"] as? String == type, let id = o["id"] as? String, matches(ulid, id),
      let ts = (o["ts"] as? String).flatMap(ISOTime.parse), let device = o["device_id"] as? String, DialogAnswerRequest.isDeviceId(device),
      let osig = o["osig"] as? String
    else { return .failure(.shape) }
    var covered = o
    for k in unsigned { covered[k] = nil }
    // a frame holding anything this version cannot write in canonical form (a nested value) is not one of these frames
    guard let canonical = RestartProofCheck.canonical(covered) else { return .failure(.shape) }
    switch OwnerSignature.check(signed: canonical, osig: osig, deviceId: device, pinnedKey: pinnedKey) {
    case .device?: return .failure(.device)
    case .signature?: return .failure(.signature)
    case nil: return .success(Frame(o: o, id: id, deviceId: device, tsMs: ts * 1000))
    }
  }
}

/// The ids of the `term.open` frames this app has already acted on, kept in `run/shell-seen.json` so a copy of an open frame is refused after
/// a relaunch too. The memory list is the authority (seeded once from the file at start); a frame is only good for `maxAgeMs` either way, so
/// an entry is dropped ten minutes after its own time. Nothing typed is ever recorded here: only frame ids.
public final class RemoteShellSeen: @unchecked Sendable {
  public static let keepMs: Double = 10 * 60_000
  public static let keepMost = 256

  private let lock = NSLock()
  private let path: String?
  private var seen: [(id: String, atMs: Double)] = []

  /// `path`: where the list is kept; nil keeps it in memory only.
  public init(path: String?) {
    self.path = path
    if let path, case .data(let d) = SmallFile.read(path: path, maxBytes: 64 * 1024),
      let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], JSONValue.int(o["v"]) == 1, let list = o["seen"] as? [[String: Any]]
    {
      seen = list.compactMap { e in
        guard let id = e["id"] as? String, let at = JSONValue.int(e["at"]) else { return nil }
        return (id, Double(at))
      }
    }
  }

  public func contains(_ id: String) -> Bool { lock.withLock { seen.contains { $0.id == id } } }

  /// Remembers `id` (seen at `atMs`, this Mac's clock) before anything is started for it. False when the list could not be written: the
  /// caller starts nothing then, or a copy of the frame could start a shell after a relaunch. The id stays remembered in memory either way.
  @discardableResult
  public func record(_ id: String, atMs: Double) -> Bool {
    lock.withLock {
      seen.removeAll { atMs - $0.atMs > Self.keepMs }
      seen.append((id, atMs))
      if seen.count > Self.keepMost { seen.removeFirst(seen.count - Self.keepMost) }
      guard let path else { return true }
      let list = seen.map { ["id": $0.id, "at": Int($0.atMs)] as [String: Any] }
      let data = (try? JSONSerialization.data(withJSONObject: ["v": 1, "seen": list], options: [.sortedKeys])) ?? Data()
      return (try? AtomicFile.write(data, to: path, mode: 0o600)) != nil
    }
  }
}

extension DeviceKeys {
  /// The name the owner gave a paired device ("Alex's iPhone"), for the indicator: devices.json's `name`, without control characters and at
  /// most 40 characters. A name that is missing or empty reads as "a paired device". Only for words on screen; never a way to tell devices apart.
  public static func label(of deviceId: String, devicesPath: String) -> String {
    let fallback = "a paired device"
    guard DialogAnswerRequest.isDeviceId(deviceId), case .data(let d) = SmallFile.read(path: devicesPath, maxBytes: 256 * 1024),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let devices = root["devices"] as? [[String: Any]],
      let name = devices.first(where: { $0["id"] as? String == deviceId })?["name"] as? String
    else { return fallback }
    let clean = String(String.UnicodeScalarView(name.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7f }.prefix(40)))
      .trimmingCharacters(in: .whitespaces)
    return clean.isEmpty ? fallback : clean
  }
}
