import Foundation

/// The `sdk_default` switch in desktop.json, the key the bridge reads (`readSdkDefault`, apps/bridge/src/sdk-thread/default-runtime.ts):
/// only a real JSON `true` at the top level is on; a missing file, unreadable bytes or any other value is off. The one Swift reader of the switch
/// (#240 adds the thread rule beside it). The file is the one truth for the switch: the app keeps no copy of it in its config (a copy read at launch
/// would be written back by every later save), every reader reads the file, and the toggle and the phone's hand-off change it through `write`.
public enum SdkDefault {
  public static let field = "sdk_default"

  /// The Mac's twin of the bridge's `effectiveRuntime`, same rule order: an explicit `sdk` or `cli` wins; else a fleet lead needs the opt-in to follow
  /// the switch. Any other `runtime` value (null, a number, another word or case) reads as unset. The caller has already judged the thread
  /// dedicated (the bridge's `configuredRuntime` only lets a dedicated thread inherit the switch; a shared one is cli), and
  /// `DedicatedSettings.readable` only sorts dedicated entries. One shared table holds both sides (Tests/Fixtures/sdk-handoff/default-runtime.json).
  public static func runtimeIsSdk(_ thread: [String: Any], on: Bool, config: [String: Any] = [:]) -> Bool {
    if let runtime = thread["runtime"] as? String, runtime == "sdk" || runtime == "cli" { return runtime == "sdk" }
    // exactly `true`: a number or text is not a lead (the bridge's `=== true`)
    if JSONValue.bool((thread["session_opts"] as? [String: Any])?["fleet_lead"]) == true { return on && fleetLeadsEnabled(config) }
    return on
  }

  static func fleetLeadsEnabled(_ config: [String: Any]) -> Bool {
    JSONValue.bool(config["sdk_fleet_leads"]) == true
  }

  /// desktop.json's bytes to the switch.
  public static func read(_ data: Data?) -> Bool {
    guard let data, let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
    return JSONValue.bool(root[field]) == true
  }

  /// The same, from a path; nil or empty is off.
  public static func read(atPath path: String?) -> Bool {
    guard let path, !path.isEmpty else { return false }
    return read(FileManager.default.contents(atPath: path))
  }

  public enum WriteResult: Equatable, Sendable {
    case written
    /// There is no desktop.json yet: Talos is not set up, and a toggle must not be what creates the file (`PreSetup`).
    case noFile
    /// The file is there and is not a JSON object: it is left as it is, for the owner to see (`ConfigFile.save` sets such a file aside).
    case unreadable
    case failed
  }

  /// Sets the key to a real `true` or `false` and keeps every other key of the file as it is. The file is rewritten whole in one atomic step
  /// (a temp file in the same folder, renamed over it, 0600); nothing else of the app's config is written, so no stale value of another key
  /// goes with it. The supervisor runs this on its own queue, so it never overlaps its save of the rest of the file.
  public static func write(_ on: Bool, atPath path: String) -> WriteResult {
    guard let data = FileManager.default.contents(atPath: path) else { return .noFile }
    guard var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return .unreadable }
    if JSONValue.bool(root[field]) == on { return .written }
    root[field] = on
    do {
      let out = try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes])
      try AtomicFile.write(out, to: path)
      return .written
    } catch { return .failed }
  }
}
