import Foundation

/// "Keep it working when I quit Talos": the plain face of the terminal host choice (`host` in `desktop.json`). On is the automatic
/// host, which keeps the agent in tmux when tmux is usable (so it outlives Talos); off is Talos's own terminal, which stops with
/// Talos. The three-way choice stays in Setup; this switch is the same setting with the engineer words taken out.
public enum KeepWorking {
  /// What the switch shows: the agent really would outlive Talos with this saved choice on this Mac. On the SDK the background helper runs
  /// it, whatever the saved choice.
  public static func isOn(choice: DesktopConfig.Host, tmuxUsable: Bool, onSdk: Bool = false) -> Bool {
    onSdk || HostChoice.usesTmux(choice: choice, tmuxUsable: tmuxUsable)
  }

  /// Under the switch while the agent runs on the SDK (it shows on and locked).
  public static let onSdkNote = "Your agent keeps working when you quit Talos. To stop it too, use \(MacWords.quitAndStopMyAgent) in \(MacWords.tabSetup)."

  /// What a flip saves.
  public static func choice(turningOn on: Bool) -> DesktopConfig.Host { on ? .auto : .direct }

  /// Why the switch cannot be flipped right now.
  public enum Lock: Equatable, Sendable { case onSdk, agentAndThreadsRun, threadsRun, agentRuns, noHelper }

  /// The one rule, for the words below and for the code the page gets (`MacSettingsGate`); nil when it can be flipped.
  public static func lock(sessionUp: Bool, workersRunning: Bool, helperAvailable: Bool, onSdk: Bool = false) -> Lock? {
    if onSdk { return .onSdk }
    if sessionUp && workersRunning { return .agentAndThreadsRun }
    if workersRunning { return .threadsRun }
    if sessionUp { return .agentRuns }
    return helperAvailable ? nil : .noHelper
  }

  /// The same in plain words; nil when it can be flipped.
  public static func lockNote(sessionUp: Bool, workersRunning: Bool, helperAvailable: Bool, onSdk: Bool = false) -> String? {
    switch lock(sessionUp: sessionUp, workersRunning: workersRunning, helperAvailable: helperAvailable, onSdk: onSdk) {
    case nil: return nil
    case .onSdk: return onSdkNote
    case .agentAndThreadsRun: return "Stop your agent and your thread agents to change this."
    case .threadsRun: return "Stop your thread agents to change this."
    case .agentRuns: return "Stop your agent to change this."
    case .noHelper: return "Your agent stops when you quit Talos: this Mac is missing a helper that keeps it going."
    }
  }
}
