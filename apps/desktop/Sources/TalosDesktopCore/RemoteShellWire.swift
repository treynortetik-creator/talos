import Foundation

/// The lines on `run/shell.sock`, both ways: one JSON object per line, UTF-8, at most `maxLineBytes` each. Every field is required and no
/// other field is allowed, so a line that parses is exactly what the contract says. A line that does not parse, an unknown `op` or a field out
/// of range ends the connection with no answer (`RemoteShellWire.parse` returns nil): the bridge is not trusted to be right, only to be spoken
/// to strictly. The contract is `rterm-shell-contract.md`; the bridge side is `apps/bridge/src/term/shell-link.ts`.
public enum RemoteShellWire {
  public static let maxLineBytes = 256 * 1024
  /// A `out` frame carries at most this many raw bytes; a `key` at most the second.
  public static let outMaxBytes = 16 * 1024
  public static let keyMaxBytes = 128 * 1024
  /// The size a shell is given and may be resized to: any size the bridge sends is clamped to these.
  public static let colsRange = 20...500
  public static let rowsRange = 5...200
  /// No owner input for this long, and this long in all.
  public static let idleSeconds = 600
  public static let maxSeconds = 3600

  public enum Op: Equatable, Sendable {
    /// The owner's `term.open` frame, exactly as delivered.
    case open(Data)
    /// One owner `term.input` frame, exactly as delivered.
    case input(Data)
    case resize(cols: Int, rows: Int)
    case keyframe
    case close(why: String)
  }

  /// One line from the bridge (without its newline), or nil when it is not exactly one of the five ops.
  public static func parse(_ line: Data) -> Op? {
    guard line.count <= maxLineBytes, let o = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any], let op = o["op"] as? String
    else { return nil }
    func fields(_ names: Set<String>) -> Bool { Set(o.keys) == names.union(["op"]) }
    func bytes(_ key: String) -> Data? {
      guard let s = o[key] as? String, !s.isEmpty else { return nil }
      return DeviceKeys.base64url(s)
    }
    switch op {
    case "open":
      guard fields(["signed_b64url"]), let d = bytes("signed_b64url") else { return nil }
      return .open(d)
    case "input":
      guard fields(["signed_b64url"]), let d = bytes("signed_b64url") else { return nil }
      return .input(d)
    case "resize":
      // the bridge has verified the owner's `term.resize` and sends sizes in range; whatever arrives is clamped here all the same
      guard fields(["cols", "rows"]), let c = JSONValue.int(o["cols"]), let r = JSONValue.int(o["rows"]) else { return nil }
      return .resize(cols: clamp(c, colsRange), rows: clamp(r, rowsRange))
    case "keyframe":
      return fields([]) ? .keyframe : nil
    case "close":
      guard fields(["why"]), let why = o["why"] as? String, isWord(why) else { return nil }
      return .close(why: why)
    default:
      return nil
    }
  }

  public static func clamp(_ n: Int, _ r: ClosedRange<Int>) -> Int { min(max(n, r.lowerBound), r.upperBound) }

  /// A `why` is a word: `^[a-z][a-z_]{0,23}$`, as `term.closed` has it.
  static func isWord(_ s: String) -> Bool {
    let u = Array(s.utf8)
    guard (1...24).contains(u.count), u[0] >= 0x61, u[0] <= 0x7A else { return false }
    return u.allSatisfy { ($0 >= 0x61 && $0 <= 0x7A) || $0 == 0x5F }
  }

  /// Raw bytes as base64url without padding, as the bridge's frames carry them.
  public static func b64(_ bytes: [UInt8]) -> String {
    Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  // MARK: app -> bridge (no newline)

  private static func line(_ o: [String: Any]) -> Data {
    (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data()
  }

  public static func opened(termId: String, cols: Int, rows: Int) -> Data {
    line(["op": "opened", "term_id": termId, "cols": cols, "rows": rows, "idle_s": idleSeconds, "max_s": maxSeconds])
  }
  public static func out(at: UInt64, bytes: [UInt8]) -> Data { line(["op": "out", "at": at, "b64": b64(bytes)]) }
  public static func key(at: UInt64, bytes: [UInt8]) -> Data { line(["op": "key", "at": at, "b64": b64(bytes)]) }
  public static func inputAck(n: Int) -> Data { line(["op": "input_ack", "n": n]) }
  public static func closed(why: String) -> Data { line(["op": "closed", "why": why]) }

  /// What the app says in `closed{why}` (the bridge maps them to `term.closed`): TERM_CLOSE_WHY's words and the three new ones.
  public enum Why {
    public static let refused = "refused"
    public static let tooMany = "too_many"
    public static let idle = "idle"
    public static let max = "max"
    public static let closedAtMac = "closed_at_mac"
    /// The shell ended by itself (`exit`, Ctrl+D).
    public static let shellEnded = "pane_gone"
    /// The shell could not be started.
    public static let noShell = "no_pane"
    /// A write into the shell failed: nothing is retried.
    public static let inputFailed = "input_failed"
  }
}
