import Foundation

/// The background helper: a LaunchAgent (`com.talos.supervise`) that runs `talos-app supervise` for the app's Talos home, so thread
/// sessions and an SDK Main keep running when the app quits. The plist itself is written by the TS side (`talos-app supervise launchd
/// install`, idempotent: unchanged contents mean no reload); this file holds what the app decides: when to ask for it, the settings file it
/// needs, and the words for its state.
public enum SuperviseAgent {
  public static let label = "com.talos.supervise"
  /// `--app`: the install refuses unless the home is the one the Mac app itself uses (desktop.json's TALOS_APP_HOME, else
  /// ~/.config/talos/app), so the helper never runs beside the app's own pane on another home. The app never passes `--replace`: moving
  /// the helper from another home is the owner's own command.
  public static let installArguments = ["supervise", "launchd", "install", "--app"]
  /// The seam for reset/uninstall: nothing in the app resets the install today, so nothing calls this yet (`SuperviseAgentHost.turnOff`).
  public static let offArguments = ["supervise", "launchd", "off"]

  public enum State: Equatable, Sendable {
    /// launchd does not have it (not installed, or booted out).
    case notLoaded
    /// Loaded but no process right now (a second copy that stepped aside, or settings that did not read). The next install starts it.
    case idle
    case running(pid: Int)
  }

  /// The state from `launchctl print gui/<uid>/com.talos.supervise`: its exit status and its output.
  public static func state(printStatus: Int32, printOutput: String) -> State {
    guard printStatus == 0 else { return .notLoaded }
    guard let r = printOutput.range(of: "(?m)^\\s*pid = (\\d+)", options: .regularExpression) else { return .idle }
    let digits = printOutput[r].filter(\.isNumber)
    return Int(digits).map { .running(pid: $0) } ?? .idle
  }

  /// #1277: when the app asks the install again for a helper that died. Only a loaded helper with no process is asked (a helper that
  /// is not loaded was turned off: only the launch-time install loads it), at most once a minute, also while the owner has stopped
  /// Main (the helper's own startup honours that stop). After `backoffAfter` asks in a row that leave it stopped, once per `backoffGap`.
  public struct RestartTracker: Sendable {
    public var lastAsk: Date?
    public private(set) var failures = 0
    public let minGap: TimeInterval
    public let backoffAfter: Int
    public let backoffGap: TimeInterval

    public init(minGap: TimeInterval = 60, backoffAfter: Int = 3, backoffGap: TimeInterval = 900) {
      self.minGap = minGap
      self.backoffAfter = backoffAfter
      self.backoffGap = backoffGap
    }

    public var backedOff: Bool { failures >= backoffAfter }

    public func shouldAsk(state: State, now: Date) -> Bool {
      guard state == .idle else { return false }
      guard let lastAsk else { return true }
      return now.timeIntervalSince(lastAsk) >= (backedOff ? backoffGap : minGap)
    }

    public mutating func asked(at now: Date) { lastAsk = now }

    /// What the helper's state was after an ask: running clears the count, anything else adds one.
    public mutating func result(_ state: State) {
      if case .running = state { failures = 0 } else { failures += 1 }
    }
  }

  /// The one plain line in the menu, outside Advanced.
  public static func menuLine(_ s: State) -> String {
    switch s {
    case .running: return "Background helper: running"
    case .idle: return "Background helper: stopped"
    case .notLoaded: return "Background helper: not running"
    }
  }

  /// The menu's lines for the helper: its state, and, while it is not running, why the app's last install was refused or failed (the
  /// first line of what `talos-app` said). A line that has engineer words in it is replaced by a plain one; the log keeps the whole text.
  public static func menuLines(_ s: State, problem: String) -> [String] {
    if case .running = s { return [menuLine(s)] }
    guard let why = problemLine(problem) else { return [menuLine(s)] }
    return [menuLine(s), why]
  }

  /// The first line of a problem, when it is in plain words; a generic line when it is not; nil when there was no problem.
  public static func problemLine(_ note: String) -> String? {
    let first = note.split(whereSeparator: \.isNewline).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
    if first.isEmpty { return nil }
    let engineer = first.range(of: "(?i)launch|supervis|json|plist|bootstrap|bootout|talos-app|--|/", options: .regularExpression) != nil
    if engineer || !MacWords.forbiddenWords(in: first).isEmpty { return "It could not be set up; the details are in the log." }
    return first
  }

  /// Advanced may say what it is.
  public static func advancedLine(_ s: State) -> String {
    switch s {
    case .running(let pid): return "supervise: running, pid \(pid)"
    case .idle: return "supervise: loaded, no process"
    case .notLoaded: return "supervise: not loaded"
    }
  }

  // MARK: supervisor.json

  public enum SettingsChange: Equatable, Sendable {
    /// The file already says it (or is the owner's in a way this must not touch): write nothing.
    case none
    case write(Data)
    /// The file is there and is not a JSON object: left alone, never replaced.
    case unreadable
  }

  /// What `supervisor.json` in the app's Talos home needs: `agent_dir` (desktop.json's agent folder, absolute), kept in step with the app,
  /// and `claude_path`, which is filled with "auto" ONLY when it is missing or not a string. A path the owner set by hand is never
  /// replaced. Written only when something changes; every other field is kept as it is. Never a token: the sign-in
  /// token has its own file in the home and `supervise` refuses a settings file that names one.
  public static func settings(existing: Data?, agentDir: String, userHome: String) -> SettingsChange {
    var object: [String: Any] = [:]
    if let existing {
      guard let parsed = (try? JSONSerialization.jsonObject(with: existing)) as? [String: Any] else { return .unreadable }
      object = parsed
    }
    let wanted = absolute(agentDir, userHome: userHome)
    let haveDir = (object["agent_dir"] as? String).map { absolute($0, userHome: userHome) }
    let claudeSet = object["claude_path"] is String
    if existing != nil, haveDir == wanted, claudeSet { return .none }
    object["agent_dir"] = wanted
    if !claudeSet { object["claude_path"] = "auto" }
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    else { return .unreadable }
    return .write(data + Data("\n".utf8))
  }

  /// The home sent to `talos-app`: `~` resolved and the path tidied. The TS side compares it with its own rule for the app's home and
  /// refuses a spelling it cannot match, so the app never sends `~/...`.
  public static func expandedHome(_ home: String, userHome: String) -> String { absolute(home, userHome: userHome) }

  private static func absolute(_ path: String, userHome: String) -> String {
    let p = path == "~" ? userHome : path.hasPrefix("~/") ? userHome + "/" + path.dropFirst(2) : path
    return (p as NSString).standardizingPath
  }
}
