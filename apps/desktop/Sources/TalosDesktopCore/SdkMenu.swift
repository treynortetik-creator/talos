import Foundation

/// What the menu says of the threads whose session the bridge runs itself (`runtime: sdk`): one row each, from the runner's own file
/// (`sdk-workers.json`, SdkWorkers), and whether the numbers can be trusted. Decided apart from SwiftUI so a test can walk it.
public enum SdkMenu {
  public struct Row: Equatable, Sendable {
    public var id: String
    public var name: String
    /// The state in the Mac's words (`TerminalPane.stateText`; an idle SDK thread reads "Ready").
    public var word: String
    /// "Open terminal" is offered: only while the runner can act on it (a runner that is not running would leave the thread waiting).
    public var canOpenTerminal: Bool
    /// One line for the menu.
    public var title: String
  }

  public struct Snapshot: Equatable, Sendable {
    public var rows: [Row] = []
    /// The numbers are the last the runner wrote, and nobody is writing them now.
    public var stale = false
    public var note: String? { stale && !rows.isEmpty ? SdkMenu.staleNote : nil }
    public init(rows: [Row] = [], stale: Bool = false) {
      self.rows = rows
      self.stale = stale
    }
  }

  public static let staleNote = "The Talos server is not running, so these may be out of date."
  public static let staleSuffix = " (last known)"
  public static let openTerminalTitle = "Open terminal"

  /// The runner is not writing when the bridge is down: no `status.json` to say it is up, a dead or silent process, or another bridge in
  /// charge. Healthy, headless and relay-down bridges still run their threads, so those are not stale.
  public static func isStale(_ bridge: BridgeStatus.Health?) -> Bool {
    switch bridge {
    case .healthy, .headless, .relayDown: return false
    case .stale, .dead, .superseded, .none: return true
    }
  }

  public static func word(_ state: String) -> String { state == "live" ? "Ready" : ThreadSessions.stateText(state) }

  /// `threads`: the config's SDK threads (id, name), in the order the owner gave them. A thread the runner has no entry for yet reads "Not started".
  public static func snapshot(threads: [(id: String, name: String)], workers: SdkWorkers.Read, bridge: BridgeStatus.Health?) -> Snapshot {
    let stale = isStale(bridge)
    var known: [String: SdkWorkers.Thread] = [:]
    if case .ok(let all) = workers { known = all }
    var out = Snapshot(stale: stale)
    for t in threads {
      let state = known[t.id]?.state ?? "off"
      // a torn registry says nothing of any thread: not a guess
      let w = workers == .torn ? "Unknown" : word(state)
      out.rows.append(
        Row(
          id: t.id, name: t.name, word: w, canOpenTerminal: !stale,
          title: "\(t.name): \(w)\(stale ? staleSuffix : "")"))
    }
    return out
  }

  /// The SDK threads of config.json, in its order, with their names (the id when a thread has none). Empty when the file cannot be read, the
  /// dedicated switch is off, or none is on the SDK.
  public static func configThreads(_ config: Data?) -> [(id: String, name: String)] {
    guard let config, let root = (try? JSONSerialization.jsonObject(with: config)) as? [String: Any],
      let list = root["threads"] as? [Any]
    else { return [] }
    return list.compactMap { raw in
      guard let t = raw as? [String: Any], t["runtime"] as? String == "sdk", t["archived"] as? Bool != true,
        let id = t["id"] as? String, WorkerSpec.isThreadId(id)
      else { return nil }
      return (id, (t["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id)
    }
  }
}
