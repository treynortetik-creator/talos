import Foundation

/// Whether the menu's "Restart your agent" can be pressed (#1419). On the SDK runtime it restarts the background helper (and with it
/// SDK Main) whatever terminal host is set: no pane of ours is involved, so neither the host nor the session lock matters there. It is
/// offered while SDK Main runs or is stalled (its host's file names a live process), and while the helper's published phase is stopped:
/// a stopped Main stays stopped by the helper's own rule, so there Restart asks the helper to start it (#1432). On the CLI runtime it is the pane's restart, which the lock
/// holder alone may do.
public enum RestartAgentMenu {
  public static func enabled(configured: Bool, onSdk: Bool, sdkMainRunning: Bool = false, helperStopped: Bool = false, sessionIsUp: Bool, holdsSessionLock: Bool) -> Bool {
    guard configured else { return false }
    if onSdk { return sdkMainRunning || helperStopped }  // a stopped Main is started by Restart (#1432)
    return !(sessionIsUp && !holdsSessionLock)
  }

  /// #1655: the SDK menu's Start: shown whenever the helper's Main is stopped (the owner's Stop, a failed start), whatever the
  /// "Start my agent when Talos opens" setting says (that one only decides what an open does on its own).
  public static func offersStart(configured: Bool, onSdk: Bool, sdkMainRunning: Bool, helperStopped: Bool) -> Bool {
    configured && onSdk && helperStopped && !sdkMainRunning
  }

  /// Asked first when Main is in the middle of a turn: a restart ends it, and the helper's thread sessions restart with it.
  public static let busyWarning =
    "Your agent is working on something. Restarting it now stops that work, and any thread sessions that run in the background restart too."
  public static let busyTitle = "Restart your agent now?"
}
