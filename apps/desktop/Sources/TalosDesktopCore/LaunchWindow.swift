import Foundation

/// Open the owner's chat once per launch after setup, including at login when enabled. A watchdog relaunch stays in the background.
public struct LaunchWindowGate: Sendable {
  private var spent = false
  public init() {}

  /// True at most once for the life of this value, and only when every condition holds. A refusal does not use up the gate.
  public mutating func shouldOpen(enabled: Bool, setUp: Bool = true, rescueRelaunch: Bool = false, setupHolds: Bool = false) -> Bool {
    guard enabled, setUp, !rescueRelaunch, !setupHolds, !spent else { return false }
    spent = true
    return true
  }
}
