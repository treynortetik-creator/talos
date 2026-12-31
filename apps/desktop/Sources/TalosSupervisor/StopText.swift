import Foundation
import TalosDesktopCore

/// One plain sentence per way the session stops (audit D41). The menu used to print the Swift value, `stopped
/// (startFailed("…"))`.
extension Supervisor.StopReason {
  public var plainSentence: String {
    switch self {
    case .user: return "Stopped."
    case .crashLoop: return "The agent kept crashing, so Talos stopped restarting it."
    case .resumeMissing: return "The last conversation can't be resumed."
    case .noNotice: return "The restart wasn't confirmed in time."
    case .crashedNoAutoRestart: return "The agent crashed and auto-restart is off."
    case .cleanExitLoop: return "Your agent kept closing, so Talos stopped restarting it."
    case .tmuxUnanswered: return TmuxUnansweredText.unanswered
    case .tmuxResetFailed: return TmuxUnansweredText.resetFailed
    case .startFailed: return startCause ?? Self.startFailedOtherwise
    }
  }

  /// Any cause without words of its own: some never pass on a second try (the extra lock refuses the folder), so it says where the reason is.
  static let startFailedOtherwise = "Your agent couldn\u{2019}t start. Try again. If it keeps happening, the reason is in \(MacSettingsText.setupPath): \(MacSettingsNativeRow.appLog.title)."

  /// Why a start failed, in plain words, when the owner can do something about it; nil for the rest. The raw reason is in the log
  /// (`start_failed why=`).
  public var startCause: String? {
    guard case .startFailed = self else { return nil }
    let d = startDetail
    if d.hasPrefix("claude was not found") { return "Talos can\u{2019}t find Claude on this Mac. Install it, then try again." }
    if d.hasPrefix(BundledPython.heldPrefix) { return SetupFailure.python(log: d).line }
    if d.hasPrefix("the agent folder ") { return "Your agent\u{2019}s folder is missing. Put it back or choose another." }
    if d.hasPrefix("Talos could not end the other agent") { return "Another agent is still running and Talos couldn\u{2019}t end it. Quit it yourself, then try again." }
    if !d.isEmpty, [SupervisorNotice.sessionIdInvalid, SupervisorNotice.earlierSessionIdInvalid].contains(where: {
      $0.hasPrefix(d.replacingOccurrences(of: "\u{2026}", with: ""))
    }) {
      return SupervisorNotice.sessionIdInvalid
    }
    switch d {
    case SupervisorNotice.anotherInstanceDetail: return "Another copy of Talos is already running your agent. Quit it, then try again."
    case SupervisorNotice.configUnreadableShort: return "Talos can’t read its settings file. Ask the person who helps you with Talos to check the file."
    case MainRuntimeChoice.earlierAgentLine: return "An earlier agent is still running. Quit it or restart your Mac, then try again."
    case Supervisor.ownPaneRunningLine.count > 140 ? String(Supervisor.ownPaneRunningLine.prefix(140)) + "\u{2026}" : Supervisor.ownPaneRunningLine:
      return "Your agent is already running, but Talos couldn\u{2019}t connect to it. Quit Talos and open it again."
    default: return nil
    }
  }

  /// The raw why of a failed start ("claude was not found (claude_path auto)"), one line: for the log and to tell causes apart, never on screen.
  public var startDetail: String {
    guard case .startFailed(let why) = self else { return "" }
    var d = why.trimmingCharacters(in: .whitespacesAndNewlines)
    if d.hasPrefix("start failed: ") { d.removeFirst("start failed: ".count) }
    d = String(d.split(whereSeparator: \.isNewline).first ?? "").trimmingCharacters(in: .whitespaces)
    if d.count > 140 { d = String(d.prefix(140)) + "…" }
    return d
  }

  /// Starting again with the same conversation id fails the same way, so only a new conversation helps.
  public var retryCannotWork: Bool {
    switch self {
    case .resumeMissing: return true
    case .startFailed(let why): return why == SupervisorNotice.sessionIdInvalid || why == SupervisorNotice.earlierSessionIdInvalid
    default: return false
    }
  }

  /// A stop the owner did not ask for: the menu offers Try again.
  public var isFailure: Bool { if case .user = self { return false } else { return true } }
}

/// The supervisor's phase as the pairing block reads it: only a running agent lets a device be connected; anything else is told, with the
/// supervisor's own reason when it has one.
extension Supervisor.Phase {
  public var pairingState: PairingBlock.AgentState {
    switch self {
    case .running: return .running
    case .starting, .cleaningUp, .waitingToRestart: return .starting
    case .idle, .stopping: return .notRunning(reason: nil)
    case .blocked: return .notRunning(reason: "Another agent is already using this account.")
    case .stopped(let r): return .notRunning(reason: r.isFailure ? r.plainSentence : nil)
    }
  }
}

/// What pairing asks "is Talos running here?": the pane's phase, or Main up on the SDK (no pane ever runs there and the phase stays idle).
/// The SDK host's own word (`sdkMainUp`, the source the menu's "Main: runs in the background" and the setup wait read) counts as running.
extension Supervisor.Status {
  public var pairingState: PairingBlock.AgentState {
    if mainRuntime == .sdk && sdkMainUp { return .running }
    return phase.pairingState
  }
}
