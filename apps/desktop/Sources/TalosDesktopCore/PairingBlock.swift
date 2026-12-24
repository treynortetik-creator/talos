import Foundation

/// Whether connecting a device (this Mac or a phone) may start: the supervisor's own phase decides, never a sentence the enroll program
/// prints. A running agent is never blocked, even when its relay link is down or its status is stale (enrolment stays reachable while
/// disconnected). Anything else is told before any code is made or any words are shown.
public enum PairingBlock {
  public enum AgentState: Equatable, Sendable {
    case running
    /// Launched, not up yet.
    case starting
    /// Not started, stopped, blocked or stopping; `reason` is the supervisor's own plain sentence when it has one.
    case notRunning(reason: String?)
    /// Not up, and Claude isn't signed in on this Mac.
    case claudeSignedOut

    /// Claude not being signed in is why an agent isn't up, so it is what gets said, never "starting" or "not running". A running
    /// agent is never blocked.
    public func behindSignIn(_ signedOut: Bool) -> AgentState { signedOut && self != .running ? .claudeSignedOut : self }
  }

  public enum Decision: Equatable, Sendable {
    case proceed
    case starting
    case notRunning(reason: String?)
    case claudeSignedOut
  }

  /// nil state: the caller cannot tell (no supervisor to ask), which never blocks.
  public static func decide(_ state: AgentState?) -> Decision {
    switch state {
    case nil, .running?: return .proceed
    case .starting?: return .starting
    case .notRunning(let r)?: return .notRunning(reason: r)
    case .claudeSignedOut?: return .claudeSignedOut
    }
  }

  /// After Start: asks `poll` until the agent runs or `bound` seconds pass (`interval` apart, through `sleep`). Returns the last answer,
  /// so a start that failed says why. A stopped agent (it said why) ends the wait at once: it will not come up by waiting.
  public static func waitForRunning(
    poll: () -> AgentState, bound: TimeInterval, interval: TimeInterval = 0.5, sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }
  ) -> AgentState {
    var waited: TimeInterval = 0
    var last = poll()
    while waited < bound {
      if last == .running || last == .claudeSignedOut { return last }
      if case .notRunning(let r) = last, r != nil { return last }
      sleep(interval)
      waited += interval
      last = poll()
    }
    return last
  }

  /// The words for the block. No command, no Terminal.
  public static func message(for d: Decision) -> (title: String, body: String)? {
    switch d {
    case .proceed: return nil
    case .starting: return (SignInHelp.startingTitle, SignInHelp.startingBody)
    case .notRunning(let reason):
      return (SignInHelp.noAgentTitle, [reason, SignInHelp.noAgentBody].compactMap { $0 }.joined(separator: " "))
    case .claudeSignedOut: return (SignInHelp.signedOutTitle, SignInHelp.signedOutBody)
    }
  }
}
