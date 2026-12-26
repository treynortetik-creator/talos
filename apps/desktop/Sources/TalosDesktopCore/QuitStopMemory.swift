import Foundation

/// #1655: "Quit Talos (stops your agent)" on the SDK runtime sends the background helper the owner's Stop, and the helper keeps its stop marker
/// (`supervisor-stopped`) until a start. Opening Talos again did not lift it, so the agent stayed stopped even with "Start Talos when
/// Talos opens" on, while the same quit on the app's own pane starts a new agent at the next open. The quit's Stop is sent with `--quit`, which
/// has the helper write `stopped-by: owner-quit` into the marker (a guarded file no agent may touch). The next open lifts a marker that says so.
public enum QuitStopMemory {
  /// The marker names the app's own quit-stop as its author.
  public static func isQuitMarker(_ marker: Data?) -> Bool {
    guard let marker else { return false }
    return String(decoding: marker.prefix(256), as: UTF8.self).split(separator: "\n").contains { $0 == "stopped-by: owner-quit" }
  }

  /// Whether this launch starts SDK Main again for the quit that stopped it: only that marker, only with the setting on, never on a rescue
  /// relaunch, and only on the SDK. Any other Stop (the owner's plain one, an agent's) stands.
  public static func liftsOnLaunch(marker: Data?, startOnOpen: Bool, relaunch: Bool, onSdk: Bool) -> Bool {
    onSdk && startOnOpen && !relaunch && isQuitMarker(marker)
  }

  /// Whether a Stop the helper still has on file is over because the agent runs in its window: the change to a window waited when the person quit
  /// with "Quit and stop" (or stopped it), and this launch started or found the agent there. Left on file, that Stop would turn the agent off at
  /// the next change to "without a window", also when that change is made already and waits for the agent to finish: the helper starts nothing
  /// while the window is there. Not after the SDK gave up: there the helper's start would start a second agent.
  public static func isOverInWindow(marker: Data?, windowUp: Bool, fellBack: Bool) -> Bool {
    windowUp && !fellBack && SdkMainStop.ownerStopMarker(marker)
  }
}
