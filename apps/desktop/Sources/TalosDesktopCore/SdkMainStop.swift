import Foundation

/// A start that failed on the SDK, as the supervisor wrote it to `<talos home>/supervisor-status.json`: `phase: stopped`, `stopReason` and an
/// optional `note`, stamped `supervisor.updated`. With Main on the SDK the app's own phase stays idle, so this file is the only place that says
/// the start is over. Pure: the setup's wait and its copied details both read the file through here.
public struct SdkMainStop: Equatable, Sendable {
  public var reason: String
  public var note: String?
  public var stage: String?
  public var updated: Date?
  /// The supervisor's id of the start attempt this stop ended (`startId`): it changes at every launch, which `supervisor.updated` does not (the
  /// supervisor restamps that at every republish of the same status). nil from a supervisor that does not write it.
  public var startId: String?

  /// Stop reasons that end a start for good: it will not come up by waiting.
  public static let failures: Set<String> = ["start_failed", "crash_loop"]

  /// nil unless the file says stopped with a reason in `reasons`. `notBefore` (a start this app began): a stop written earlier, or one with
  /// no readable time, belongs to an earlier try and is nil. Torn or unknown shapes are nil, never a guess.
  public static func read(
    _ data: Data?, notBefore: Date? = nil, reasons: Set<String> = failures, ignoringStartId: String? = nil
  ) -> SdkMainStop? {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], o["phase"] as? String == "stopped",
      let reason = o["stopReason"] as? String, reasons.contains(reason)
    else { return nil }
    let updated = ((o["supervisor"] as? [String: Any])?["updated"] as? String).flatMap(BridgeStatus.isoDate)
    // a stop of the start attempt that was already on file when our wait began is an old one, however often it is republished
    let startId = line(o["startId"])
    if let ignoringStartId, startId == ignoringStartId { return nil }
    if let notBefore { guard let updated, updated >= notBefore else { return nil } }
    return SdkMainStop(reason: reason, note: line(o["note"]), stage: line(o["stage"]), updated: updated, startId: startId)
  }

  /// The start attempt a status file names (any phase), or nil: what a wait notes when it begins.
  public static func startId(of data: Data?) -> String? {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
    return line(o["startId"])
  }

  /// One short line: the first line of the text, trimmed, at most 200 characters; nil when empty.
  static func line(_ v: Any?) -> String? {
    guard let s = v as? String else { return nil }
    let first = s.split(whereSeparator: \.isNewline).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
    return first.isEmpty ? nil : String(first.prefix(200))
  }

  /// The sentence on screen. A note about the connection to Claude (an MCP error, a closed connection) is said in the owner's words; any other
  /// note is the supervisor's own sentence; with none, the reason alone.
  public var sentence: String {
    if let note {
      let n = note.lowercased()
      if n.contains("mcp error") || n.contains("connection closed") { return OnboardingCopy.startConnectionStopped }
      return note
    }
    return reason == "crash_loop" ? OnboardingCopy.startKeptStopping : OnboardingCopy.startDidNotStart
  }
}

/// The last error line of the bridge's log, for the copied details.
public enum BridgeLogTail {
  /// The log's name in the Talos home, and its line in the copied details (support text, kept out of the screen sources' word guard).
  public static let file = "bridge.log"
  public static func detailLine(_ err: String) -> String { "Last bridge error: \(err)" }
  /// The newest line of `data` (the end of `bridge.log`) that is an error: a pino-style JSON line whose `level` is `error` (or 50 and up),
  /// shown as its `msg`. nil when there is none. At most 200 characters.
  public static func lastError(_ data: Data?) -> String? {
    guard let data, let text = String(data: data, encoding: .utf8) else { return nil }
    for raw in text.split(whereSeparator: \.isNewline).reversed() {
      guard let o = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] else { continue }
      let isError = (o["level"] as? String).map { ["error", "fatal"].contains($0.lowercased()) } ?? ((o["level"] as? Int).map { $0 >= 50 } ?? false)
      guard isError, let msg = SdkMainStop.line(o["msg"]) else { continue }
      return msg
    }
    return nil
  }
}
