import Foundation

/// #1487: the proof that the owner's own hand pressed a button in the Talos app (Restart, Start again). With Main on the SDK runtime the
/// app asks the background helper to start Main by running `talos-app supervise start`; the CLI lifts an owner's Stop only for "the owner at
/// a terminal", so a press made in the app runs that start under a pty. This file decides whether a press is real, in the same way
/// `PopupClickCheck` decides a popup click: the most recent input event AppKit handed out is a mouse button or a Return/Space key press, under a second old, from
/// the hardware (the system stamps a posted event with the poster's process id), none of ours is in flight, and it belongs to the button's
/// own place (the window the button is in; for the status menu, no window of ours).
/// It is a convenience for the owner, not a boundary: code running as the same user can fake a tty or write the control file directly.
/// Pure, so CI checks it without a window.
public enum OwnerPress {
  public enum Kind: Sendable { case leftMouseDown, leftMouseUp, returnKeyDown, spaceKeyDown, other }

  /// An event older than this was not the press that is running the action.
  public static let maxEventAge = 1.0
  /// A proof is spent by the start that follows the press at once; one older than this counts as none.
  public static let maxProofAge = 2.0
  /// Variables that mark a running agent session; the start run for a press never carries them (the CLI refuses a start that has one).
  public static let sessionVariables = ["CLAUDECODE", "TALOS_APP_WORKER_THREAD", "TALOS_SESSION_ROLE"]

  /// Made only by `mint`. `at` is the system uptime, in seconds, of the moment the press was seen.
  public struct Proof: Equatable, Sendable {
    public let at: Double
    fileprivate init(at: Double) { self.at = at }
  }

  /// Where the button is: the status menu (its click carries no window of ours, window number 0), or a window of ours by its number.
  public enum Place: Equatable, Sendable {
    case statusMenu
    case window(Int)
  }

  /// `age`: seconds between the event and now. `sourcePid` and `sourceStateId` are the event's `eventSourceUnixProcessID` and
  /// `eventSourceStateID` fields (-1 when the event has no CGEvent). nil = not a real press; fail closed on anything unknown.
  public static func mint(
    kind: Kind?, age: Double, sourcePid: Int64, sourceStateId: Int64, eventsOfOursInFlight: Bool = false,
    eventWindow: Int, place: Place, now: Double
  ) -> Proof? {
    guard let kind, kind != .other, abs(age) < maxEventAge else { return nil }
    guard sourcePid == 0, sourceStateId == PopupClickCheck.hidSystemStateId, !eventsOfOursInFlight else { return nil }
    // The event must be the button's own, not a real input event that merely came just before (an Accessibility press runs the action
    // with no event of its own, and the last one AppKit handled may be a click made in another Talos window).
    switch place {
    case .statusMenu: guard eventWindow == 0 else { return nil }
    case .window(let n): guard n > 0, eventWindow == n else { return nil }
    }
    return Proof(at: now)
  }

  /// A proof counts only while it is under `maxProofAge` old (and not from the future: a clock that moved back).
  public static func isFresh(_ proof: Proof?, now: Double) -> Bool {
    guard let proof else { return false }
    let age = now - proof.at
    return age >= 0 && age < maxProofAge
  }

  /// The environment the start runs in: the login environment without the markers of an agent session.
  public static func childEnv(_ env: [String: String]) -> [String: String] {
    env.filter { !sessionVariables.contains($0.key) }
  }
}
