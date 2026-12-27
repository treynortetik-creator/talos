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
  /// `talos-app supervise stop`: the owner's own Stop, written to the helper's control file; the helper stops Main and keeps it stopped
  /// (its stop marker, `supervisor-stopped`) until a start. On the SDK this is the only way for the app to stop Main: no pane runs.
  public static let stopArguments = ["supervise", "stop"]
  /// The same Stop for "Quit and stop": `--quit` has the helper write `stopped-by: owner-quit` in its stop marker, so the next open may lift that
  /// marker (QuitStopMemory, #1655). An agent's stop never takes the flag.
  public static let quitStopArguments = ["supervise", "stop", "--quit"]
  /// `talos-app supervise start`: the owner's own Start, written to the helper's control file (the word `start`). The helper starts Main
  /// again and clears its stop marker. On the SDK it is how the app's Start again reaches Main: no pane runs for the app to start (#1432).
  public static let startArguments = ["supervise", "start"]
  /// What `talos-app supervise start` says on stderr, as far as the app tells its answers apart (#1432). Both are the first words of
  /// the TS side's own lines (`apps/bridge/src/supervisor/cli.ts`); a test on each side pins the same text, so they cannot drift.
  /// The helper holds no lock yet (it is still being installed, or is down): nothing was asked of it.
  public static let noSupervisorLine = "talos-app: no supervisor is running"
  /// The helper refused the start because the owner's own Stop stands.
  public static let ownerStoppedRefusal = "talos-app: the owner stopped Main"
  /// Terminal text as plain lines: colour and cursor escapes and carriage returns removed (a pty gives both).
  public static func plainLines(_ output: String) -> [String] {
    let noEscapes = output.replacingOccurrences(
      of: "\u{1B}\\[[0-?]*[ -/]*[@-~]|\u{1B}\\][^\u{07}\u{1B}]*(\u{07}|\u{1B}\\\\)", with: "", options: .regularExpression)
    return noEscapes.replacingOccurrences(of: "\r", with: "").split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
  }

  /// Whether any line of `output` starts with `prefix`. A terminal merges stdout and stderr, so a warning printed first must not hide
  /// the line the app tells its answers apart by (`noSupervisorLine`, `ownerStoppedRefusal`).
  public static func hasLine(_ output: String, startingWith prefix: String) -> Bool {
    plainLines(output).contains { $0.hasPrefix(prefix) }
  }

  /// What a failed start says, for the note (which keeps its first 300 characters): the CLI's own `talos-app:` lines first, then the rest.
  public static func failureText(_ output: String) -> String {
    let lines = plainLines(output)
    let ours = lines.filter { $0.hasPrefix("talos-app:") }
    return (ours + lines.filter { !$0.hasPrefix("talos-app:") }).joined(separator: "\n")
  }
  /// "Remove Talos from this Mac" (`SuperviseAgentHost.turnOff`). `--all`: Talos's scheduler and a Talos server on this Mac stop too.
  public static let offArguments = ["supervise", "launchd", "off", "--all"]
  /// With it a Talos server on this Mac stays on: the agent moved (`MovedAway`), and the Mac it is on now may work with that server. Not for "Remove Talos".
  public static let movedFlag = "--moved"

  /// The first words of what `off` says when the helper is another Talos folder's (FOREIGN_HELPER_LINE, launchd.ts): trying again does not help.
  public static let foreignHelperPrefix = "The background helper belongs to another Talos folder"
  /// That is all that is still on (another part that would not stop has a `talos-app` line before it).
  public static func onlyForeignHelper(_ problem: String) -> Bool { problem.hasPrefix(foreignHelperPrefix) }

  /// The bridge leaves this file in the Talos home when Talos is removed and schedules were on (ASK_SCHEDULES_FILE, launchd-off-all.ts).
  public static let askSchedulesFile = "ask-schedules-on"
  public static let schedulesOnArguments = ["schedules", "on"]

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
    if case .running = s {
      // #1393 R1-1: an older kit's helper shares the label, so it can read as running while this home has no helper of its own: while
      // its refusal stands, the menu says the problem, not "running"
      if offersReplace(problem: problem), let why = problemLine(problem) { return [shown(why)] }
      return [menuLine(s)]
    }
    guard let why = problemLine(problem) else { return [menuLine(s)] }
    return [menuLine(s), shown(why)]
  }

  /// The agent card's technical lines (the helper's state, where Main runs): only while something is wrong with the helper.
  public static func cardLines(_ s: State, problem: String, runtime: MainRuntime?) -> [String] {
    if case .running = s, !offersReplace(problem: problem) { return [] }
    return menuLines(s, problem: problem) + (runtime.map { [MainRuntimeChoice.menuLine($0, advanced: false)] } ?? [])
  }

  /// What `problemLine` says for a first line that has engineer words in it.
  public static let genericProblemLine = "It could not be set up; the details are in the log."

  /// #1393: an install refused because an older kit's helper is in the way starts its first line like this (the bridge's own plain
  /// sentence, never one of the words `problemLine` replaces). Only then is "Fix it" offered.
  public static let oldHelperPrefix = "The old background helper"

  /// What the owner reads for the old-helper refusal. The refusal itself stays as the bridge wrote it: `offersReplace` looks for its first words.
  public static let olderPartLine = "An older part of Talos is in the way."
  public static func shown(_ line: String) -> String { offersReplace(problem: line) ? olderPartLine : line }

  public static func offersReplace(problem: String) -> Bool {
    problem.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(oldHelperPrefix)
  }

  /// The menu's button for the helper: while the last install's refusal names an old helper, whatever the state reads (#1393 R1-1: the old
  /// helper is loaded with a process, so the state says running).
  public static func menuOffersReplace(_ s: State, problem: String) -> Bool {
    offersReplace(problem: problem)
  }

  /// A problem's first line only when it is plain words of its own (not the generic stand-in): what a slow start may show instead of
  /// "taking too long".
  public static func plainProblemLine(_ note: String) -> String? {
    guard let line = problemLine(note), line != genericProblemLine else { return nil }
    return line
  }

  /// Start again asks the helper's install first when the last ask left a problem, or the helper is not running.
  public static func needsReinstall(problem: String, state: State) -> Bool {
    if !problem.isEmpty { return true }
    if case .running = state { return false }
    return true
  }

  /// The first line of a problem, when it is in plain words; a generic line when it is not; nil when there was no problem.
  public static func problemLine(_ note: String) -> String? {
    let first = note.split(whereSeparator: \.isNewline).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
    if first.isEmpty { return nil }
    let engineer = first.range(of: "(?i)launch|supervis|json|plist|bootstrap|bootout|talos-app|--|/", options: .regularExpression) != nil
    if engineer || !MacWords.forbiddenWords(in: first).isEmpty { return genericProblemLine }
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
