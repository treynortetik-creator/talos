import Foundation

/// "Open terminal" for a thread the bridge runs on the SDK, from the Mac's menu: the Mac's side of the bridge's terminal-on-demand flip
/// (`apps/bridge/src/sdk-thread/terminal-flip.ts`, W4). It writes what that controller writes and nothing else, in the same order:
///
///   1. the record `<home>/terminal-flips.json`: `{<thread>: {deadline, by: "terminal", from: "sdk", wrote: "cli"}}` (deadline in ms since 1970,
///      `returnMs` from now). The bridge's tick gives the thread back to the SDK when the deadline passes, and drops a record the config
///      does not agree with.
///   2. config.json: the thread's `runtime` is set to `cli` (the bridge's own write); a thread that followed the default is marked `inherited`.
///   3. the caller asks for the pane (`WorkerManager.requestResume`, a control wake), which the app holds until the runner has let go.
///
/// The runner ends its session at idle (after a running turn), leaves the session id, and the pane resumes it: no second switch, no message to Main.
public enum SdkTerminalFlip {
  /// How long a flipped thread stays on the pane with no word from a terminal view before it goes back (the bridge's TERMINAL_RETURN_MS, W4).
  public static let returnMs: Double = 15 * 60_000
  public static let fileName = "terminal-flips.json"

  public enum Outcome: Equatable, Sendable {
    case flipped
    /// The thread is not on the SDK in config.json (anything else is the ordinary open).
    case notSdk
    case failed(String)
  }

  public static func open(talosHome: String, thread: String, nowMs: Double, sdkDefault: Bool = false) -> Outcome {
    guard WorkerSpec.isThreadId(thread) else { return .failed("not a thread") }
    let configPath = talosHome + "/config.json"
    guard let data = FileManager.default.contents(atPath: configPath),
      var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], var list = root["threads"] as? [Any]
    else { return .failed("config.json cannot be read") }
    guard let at = list.firstIndex(where: { ($0 as? [String: Any])?["id"] as? String == thread }),
      var entry = list[at] as? [String: Any], SdkDefault.runtimeIsSdk(entry, on: sdkDefault, config: root)
    else { return .notSdk }
    // the record first: a stop between the two writes leaves a record with the config unchanged, which the bridge's tick drops
    let recordPath = talosHome + "/" + fileName
    var records: [String: Any] = [:]
    if let d = FileManager.default.contents(atPath: recordPath) {
      guard let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return .failed("\(fileName) cannot be read") }
      records = o  // others' records are kept as they are
    }
    var record: [String: Any] = ["deadline": Int64(nowMs + returnMs), "by": "terminal", "from": "sdk", "wrote": "cli"]
    if entry["runtime"] == nil { record["inherited"] = true }  // it follows the default: the bridge gives it back by taking the key out
    records[thread] = record
    do {
      try AtomicFile.write(try encode(records), to: recordPath, mode: 0o600)
      entry["runtime"] = "cli"  // with the default on, no key would leave the thread on the SDK
      list[at] = entry
      root["threads"] = list
      var st = stat()
      let mode = stat(configPath, &st) == 0 ? mode_t(st.st_mode & 0o777) : 0o600  // the file keeps the mode it had
      try AtomicFile.write(try encode(root), to: configPath, mode: mode)
    } catch {
      return .failed("could not write the files")
    }
    return .flipped
  }

  private static func encode(_ o: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: o, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
  }
}
