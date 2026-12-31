import Foundation

/// Where Main's conversation runs: in a pane (`cli`, Claude Code in tmux or an owned pty) or on the SDK, hosted by the bridge (`sdk`).
public enum MainRuntime: String, Equatable, Sendable { case cli, sdk }

/// Which runtime Main uses, read in one pure place from the two files that decide it. The Mac's twin of the bridge's rule
/// (`mainRuntime` and the end of `readSupervisorConfig` in apps/bridge/src/supervisor/main-config.ts, and `readSdkDefault` in
/// apps/bridge/src/sdk-thread/default-runtime.ts). The keys, for the bridge that hosts Main on the Mac to read the same way:
///
///   - `desktop.json` (the Mac's config), `main.runtime`: `"cli"` or `"sdk"`. Wins when present.
///   - `desktop.json`, `sdk_default` (top level): `true` makes an unset `main.runtime` read `sdk`. Anything else is `cli`.
///   - `<talos home>/config.json` (the bridge's config), `threads[].session_opts.fleet_lead`: a Main that is a fleet lead stays `cli` unless `sdk_fleet_leads` is true.
///
/// Differences from the bridge's rule, all on purpose:
///   - `main.runtime` lives in desktop.json here; on Linux it is supervisor.json's. The bridge reads supervisor.json only on Linux.
///   - The bridge also keeps Main on `cli` when supervisor.json has `workers: false`. The Mac has no such switch (threads' panes are
///     always the app's), so that half of the condition is absent here: a fleet-lead mark with no live fleet-lead thread is enough.
public enum MainRuntimeChoice {
  public static let field = "main.runtime"

  public enum Outcome: Equatable, Sendable {
    /// `sdkRefusedForFleetLead`: the owner wrote `main.runtime: "sdk"`, and the fleet-lead rule kept Main on `cli`.
    case runtime(MainRuntime, sdkRefusedForFleetLead: Bool)

    public var runtime: MainRuntime? {
      if case .runtime(let r, _) = self { return r }
      return nil
    }
  }

  /// Main would go to the SDK, but a tmux window of this app from before still runs: nothing starts beside it. The next start, once it is gone, goes on.
  public static let earlierAgentLine = "An earlier Talos agent is still running; restart your Mac or quit it to continue"

  /// The bridge's wording (`readDesktopSettings`, apps/bridge/src/app-managed.ts), said by the app. It names the field, never the value.
  static let skippedRuntimeLine = "The app skipped \"\(field)\" in desktop.json. Use cli or sdk."
  static let skippedMainLine = "The app skipped \"main\" in desktop.json. Use a group of settings for Main."

  /// What a mistyped `main` or `main.runtime` costs: only that field, which then reads as unset (the default decides, like the bridge).
  /// nil when nothing is mistyped. An unreadable file says nothing here: it reads as no file, as before.
  public static func warning(desktop: Data?) -> String? {
    guard let root = desktop.flatMap({ (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }), let main = root["main"] else { return nil }
    guard let obj = main as? [String: Any] else { return skippedMainLine }
    guard let raw = obj["runtime"] else { return nil }
    return (raw as? String).flatMap(MainRuntime.init(rawValue:)) == nil ? skippedRuntimeLine : nil
  }

  /// `desktop`: the bytes of desktop.json (nil: no file). `bridgeConfig`: the bytes of the bridge's config.json (nil: none).
  public static func read(desktop: Data?, bridgeConfig: Data?) -> Outcome {
    let root = desktop.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] } ?? [:]
    var chosen: MainRuntime?
    // a `main` or `main.runtime` of the wrong kind is skipped, as if unset (`warning` says so)
    if let obj = root["main"] as? [String: Any], let word = obj["runtime"] as? String { chosen = MainRuntime(rawValue: word) }
    let explicit = chosen != nil
    let wanted = chosen ?? (SdkDefault.read(desktop) ? .sdk : .cli)
    // like the bridge, the config is only looked at when the answer would be sdk
    if wanted == .sdk, needsFleetPane(bridgeConfig) { return .runtime(.cli, sdkRefusedForFleetLead: explicit) }
    return .runtime(wanted, sdkRefusedForFleetLead: false)
  }

  /// What the runtime settings say, as one word the SDK fall-back mark remembers (#1814 R1-5): the explicit `main.runtime` (or none), `sdk_default`, and what
  /// the two files resolve to. A later read with another stamp is the owner's own change of the setting (even one that reads `sdk` again), and ends the fall-back.
  public static func stamp(desktop: Data?, bridgeConfig: Data?) -> String {
    let root = desktop.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] } ?? [:]
    let word = ((root["main"] as? [String: Any])?["runtime"] as? String) ?? "unset"
    return "\(word)|sdk_default=\(SdkDefault.read(desktop))|\(read(desktop: desktop, bridgeConfig: bridgeConfig).runtime?.rawValue ?? "?")"
  }

  /// Some thread is marked `fleet_lead`, and no live thread with its own session carries the mark (`fleetLeadThread` in peer/fleet.ts):
  /// the lead is Main itself.
  static func needsFleetPane(_ data: Data?) -> Bool {
    guard let data, let config = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      !SdkDefault.fleetLeadsEnabled(config), let threads = config["threads"] as? [Any]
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
    case .sdk: return "Main: runs in the background"
    case .cli: return advanced ? "Main: in the terminal" : "Main: in its own window"
    }
  }

  /// A change that waits for Main's idle (the menu says it, so the wait is not a mystery).
  public static func changeLine(to next: MainRuntime) -> String {
    next == .sdk ? "Main will move to the background when it is idle" : "Main will move back to its own window when it is idle"
  }

  /// Main's pane waits because the SDK host's Main has not stopped yet.
  public static let waitsOnSdkHostLine = "Main's window will start when the Main in the background has stopped"

  /// Where the agent runs, as Setup says it to a person; the words of `menuLine` and the status line are under Details there.
  public static func plainLine(_ runtime: MainRuntime) -> String {
    runtime == .sdk ? "Your agent runs in the background." : "Your agent runs in its own window."
  }

  /// The status line while Main runs on the SDK (instead of "not running").
  public static let agentLineOnSdk = "in the background"
}
