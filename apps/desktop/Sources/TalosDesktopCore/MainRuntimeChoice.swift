import Foundation

/// Where Main's conversation runs: in a pane (`cli`, Claude Code in tmux or an owned pty) or on the SDK, hosted by the bridge (`sdk`).
public enum MainRuntime: String, Equatable, Sendable { case cli, sdk }

/// Which runtime Main uses, read in one pure place from the two files that decide it. The Mac's twin of the bridge's rule
/// (`mainRuntime` and the end of `readSupervisorConfig` in apps/bridge/src/supervisor/main-config.ts, and `readSdkDefault` in
/// apps/bridge/src/sdk-thread/default-runtime.ts). The keys, for the bridge that hosts Main on the Mac to read the same way:
///
///   - `desktop.json` (the Mac's config), `main.runtime`: `"cli"` or `"sdk"`. Wins when present.
///   - `desktop.json`, `sdk_default` (top level): `true` makes an unset `main.runtime` read `sdk`. Anything else is `cli`.
///   - `<talos home>/config.json` (the bridge's config), `threads[].session_opts.fleet_lead`: a Main that is a fleet lead stays `cli`.
///
/// Differences from the bridge's rule, all on purpose:
///   - `main.runtime` lives in desktop.json here; on Linux it is supervisor.json's. The bridge reads supervisor.json only on Linux.
///   - The bridge also keeps Main on `cli` when supervisor.json has `workers: false`. The Mac has no such switch (threads' panes are
///     always the app's), so that half of the condition is absent here: a fleet-lead mark with no live fleet-lead thread is enough.
public enum MainRuntimeChoice {
  public static let field = "main.runtime"
  public static let sdkDefaultField = SdkDefault.field

  public enum Outcome: Equatable, Sendable {
    /// `sdkRefusedForFleetLead`: the owner wrote `main.runtime: "sdk"`, and the fleet-lead rule kept Main on `cli`.
    case runtime(MainRuntime, sdkRefusedForFleetLead: Bool)
    /// A value that is not `cli` or `sdk` (or a `main` that is not an object): nothing starts. The text names the field.
    case invalid(String)

    public var runtime: MainRuntime? {
      if case .runtime(let r, _) = self { return r }
      return nil
    }
  }

  public static let invalidLine = "desktop.json: \"\(field)\" must be \"cli\" or \"sdk\""

  /// `desktop`: the bytes of desktop.json (nil: no file). `bridgeConfig`: the bytes of the bridge's config.json (nil: none).
  public static func read(desktop: Data?, bridgeConfig: Data?) -> Outcome {
    let root = desktop.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] } ?? [:]
    var chosen: MainRuntime?
    if let main = root["main"] {
      guard let obj = main as? [String: Any] else { return .invalid(invalidLine) }
      if let raw = obj["runtime"] {
        guard let word = raw as? String, let r = MainRuntime(rawValue: word) else { return .invalid(invalidLine) }
        chosen = r
      }
    }
    let explicit = chosen != nil
    let wanted = chosen ?? (SdkDefault.read(desktop) ? .sdk : .cli)
    // like the bridge, the config is only looked at when the answer would be sdk
    if wanted == .sdk, isFleetLeadMain(bridgeConfig) { return .runtime(.cli, sdkRefusedForFleetLead: explicit) }
    return .runtime(wanted, sdkRefusedForFleetLead: false)
  }

  /// Some thread is marked `fleet_lead`, and no live thread with its own session carries the mark (`fleetLeadThread` in peer/fleet.ts):
  /// the lead is Main itself.
  static func isFleetLeadMain(_ data: Data?) -> Bool {
    guard let data, let config = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let threads = config["threads"] as? [Any]
    else { return false }
    let entries = threads.compactMap { $0 as? [String: Any] }
    func marked(_ t: [String: Any]) -> Bool { JSONValue.bool((t["session_opts"] as? [String: Any])?["fleet_lead"]) == true }
    guard entries.contains(where: marked) else { return false }
    return !entries.contains { marked($0) && hasLeadSession($0, in: config) }
  }

  /// `!archived` and `threadSessionMode(...) === 'dedicated'` of the protocol: the switch is on, the thread asked for its own session, and it
  /// may have one (not system, not the default thread, not general or inbox).
  private static func hasLeadSession(_ t: [String: Any], in config: [String: Any]) -> Bool {
    guard JSONValue.bool(t["archived"]) != true, JSONValue.bool((config["dedicated"] as? [String: Any])?["enabled"]) == true,
      t["session"] as? String == "dedicated", let id = t["id"] as? String, t["kind"] as? String != "system",
      id != config["default_thread"] as? String, !DedicatedSettings.neverDedicated.contains(id)
    else { return false }
    return true
  }

  /// The words for the menus. Outside Advanced the plain words only (`MacWords.forbidden`); Advanced may say terminal.
  public static func menuLine(_ runtime: MainRuntime, advanced: Bool) -> String {
    switch runtime {
    case .sdk: return "Main: on the SDK"
    case .cli: return advanced ? "Main: in the terminal" : "Main: in its own window"
    }
  }

  /// A change that waits for Main's idle (the menu says it, so the wait is not a mystery).
  public static func changeLine(to next: MainRuntime) -> String {
    next == .sdk ? "Main will move to the SDK when it is idle" : "Main will move back to its own window when it is idle"
  }

  /// Main's pane waits because the SDK host's Main has not stopped yet.
  public static let waitsOnSdkHostLine = "Main's pane will start when the SDK's Main has stopped"

  /// The status line while Main runs on the SDK (instead of "not running").
  public static let agentLineOnSdk = "on the SDK"

  /// "Open terminal" for Main while it runs on the SDK: the flip to the pane at idle is #237's policy, not built yet.
  public static let openTerminalNotYet = "Main runs on the SDK. Opening its terminal from here is not available yet."
}
