import Foundation

/// What one `talos-app join --json` run came to, in terms the screen understands.
public enum JoinOutcome: Equatable, Sendable {
  case joined(host: String, fp: String)
  /// `{ok:false}`: the command's own plain sentence.
  case refused(why: String)
  /// `{ok:false, need:"replace"}`: this Mac already works with another server; the owner decides.
  case needsReplace(currentHost: String, why: String)
  /// `need:"discard_unfinished"`: an unfinished change that cannot be finished on its own; the owner is asked, then it is cleared.
  case needsDiscard(why: String)
  /// `need:"undo"`: the key and the server do not match after an unfinished change; the undo puts the earlier server back.
  case needsUndo(why: String)
  /// `need:"rejoin"`: nothing to go back to; a new invite is needed.
  case needsRejoin(why: String)
  /// A `need` this app does not know (a newer command): its sentence is shown, with a way out.
  case unknownNeed(why: String)
  /// An earlier switch did not finish (no `need`): run the undo, then the owner joins again.
  case unfinished
  case timedOut
  /// Not one JSON line of the shape the command promises (or it disagreed with its own exit code).
  case unreadable
  /// The command could not be started at all.
  case cannotRun

  /// `status` is the exit code, `stdout` everything it printed (the answer is its last line, what an agent's stray lines come before).
  public static func parse(status: Int32, timedOut: Bool, stdout: String, secrets: [String] = []) -> JoinOutcome {
    if timedOut { return .timedOut }
    // exit 2 is a usage error: its words are for a developer (and the app never gets the arguments wrong)
    if status == 2 { return .unreadable }
    let lines = stdout.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    guard let last = lines.last else { return status == 127 ? .cannotRun : .unreadable }
    guard let data = last.data(using: .utf8), let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let ok = obj["ok"] as? Bool
    else { return .unreadable }
    if ok {
      guard status == 0, let host = obj["host"] as? String, validHost(host) else { return .unreadable }
      let fp = obj["fp"] as? String ?? ""
      return .joined(host: host, fp: String(fp.prefix(100)))
    }
    guard status != 0, let why = sentence(obj["why"], secrets: secrets) else { return .unreadable }
    guard let need = obj["need"] else {
      return why == JoinCopy.unfinishedWhy ? .unfinished : .refused(why: why)
    }
    switch need as? String {
    case "replace":
      guard let current = obj["current_host"] as? String, validHost(current) else { return .unreadable }
      return .needsReplace(currentHost: current, why: why)
    case "discard_unfinished": return .needsDiscard(why: why)
    case "undo": return .needsUndo(why: why)
    case "rejoin": return .needsRejoin(why: why)
    default: return .unknownNeed(why: why)
    }
  }

  /// A host as the command reports it: `host` or `host:port`, lowercase.
  /// What this Mac's own server addresses can be (an IP address, a one-word name and an underscore are all fine there), unlike an invite.
  static func validHost(_ h: String) -> Bool {
    guard !h.isEmpty, !h.contains(where: { "/#?@% \t\n\\".contains($0) }), let o = RelayOrigin("https://" + h) else { return false }
    return o.host + (o.port.map { ":\($0)" } ?? "") == h
  }

  /// One plain line: no control characters, not empty, not a wall of text.
  static func sentence(_ v: Any?, secrets: [String]) -> String? {
    guard let s = v as? String else { return nil }
    let t = JoinRedact.text(s, secrets: secrets).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !t.isEmpty, t.count <= 300, !t.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return nil }
    return t
  }
}

/// One run's outcome and the text "Copy details" gives: the host, the exit code and what the command printed, with every code taken out.
public struct JoinRun: Equatable, Sendable {
  public var outcome: JoinOutcome
  public var details: String
  public init(outcome: JoinOutcome, details: String) {
    self.outcome = outcome
    self.details = details
  }

  public static func make(host: String, status: Int32, timedOut: Bool, stdout: String, stderr: String, secrets: [String]) -> JoinRun {
    let o = JoinOutcome.parse(status: status, timedOut: timedOut, stdout: stdout, secrets: secrets)
    func clip(_ s: String) -> String { String(JoinRedact.text(s, secrets: secrets).suffix(1500)) }
    let d = [
      "Join \(host)", timedOut ? "Stopped: it took too long" : "Exit code \(status)", "Output:", clip(stdout), "Messages:", clip(stderr),
    ].joined(separator: "\n")
    return JoinRun(outcome: o, details: d)
  }
}
