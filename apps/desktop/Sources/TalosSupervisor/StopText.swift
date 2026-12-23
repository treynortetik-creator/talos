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
    case .cleanExitLoop: return "The agent keeps exiting cleanly, so Talos stopped restarting it."
    case .tmuxUnanswered: return TmuxUnansweredText.unanswered
    case .tmuxResetFailed: return TmuxUnansweredText.resetFailed
    case .startFailed:
      let d = startDetail
      return d.isEmpty ? "The agent couldn't start." : "The agent couldn't start: \(d)."
    }
  }

  /// Just the why of a failed start ("claude was not found (claude_path auto)"), for a line that already says it couldn't start.
  public var startDetail: String {
    guard case .startFailed(let why) = self else { return "" }
    var d = why.trimmingCharacters(in: .whitespacesAndNewlines)
    if d.hasPrefix("start failed: ") { d.removeFirst("start failed: ".count) }
    d = String(d.split(whereSeparator: \.isNewline).first ?? "").trimmingCharacters(in: .whitespaces)
    if d.count > 140 { d = String(d.prefix(140)) + "…" }
    return d
  }

  /// Starting again with the same conversation id fails the same way, so only a new conversation helps.
  public var retryCannotWork: Bool { if case .resumeMissing = self { return true } else { return false } }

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
