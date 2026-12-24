import Foundation

/// What the setup's "Starting Talos" step is waiting for: the agent runs, and when this Mac has a server to connect through, the agent's
/// connection to that server is up. The supervisor's own phase decides (never a sentence a program prints); a stopped agent that says why
/// ends the wait at once, since it will not come up by waiting. Pure: the loop that asks lives in `OnboardingLive`.
public enum AgentStartWait {
  public enum Verdict: Equatable, Sendable {
    case waiting
    case up
    case failed(String)
  }

  /// What the bridge's status file says, for the wait: unread (no file or not readable: a different problem from an unhealthy bridge),
  /// unhealthy (read, but not live and connected, or from before this start), or healthy.
  public enum BridgeRead: Equatable, Sendable { case unread, unhealthy, healthy }

  public static func bridgeRead(_ data: Data?, now: Date, notBefore: Date?) -> BridgeRead {
    switch BridgeStatus.readHealth(data, now: now, notBefore: notBefore) {
    case nil: return .unread
    case .healthy?: return .healthy
    default: return .unhealthy
    }
  }

  /// How long the start may take in all (the agent, then its connection) before the screen says it is taking too long.
  public static let bound: TimeInterval = 90

  public static func verdict(agent: PairingBlock.AgentState, bridgeOnline: Bool, needsServer: Bool) -> Verdict {
    switch agent {
    case .running: return !needsServer || bridgeOnline ? .up : .waiting
    case .starting, .claudeSignedOut: return .waiting
    // right after Start the supervisor can still read "not running" with no reason: that is not a failure yet
    case .notRunning(let reason): return reason.map(Verdict.failed) ?? .waiting
    }
  }

  /// #1393: `helperLine` is the background helper's plain refusal (`SuperviseAgent.plainProblemLine`); it stands in for "taking too long".
  /// The sentence when `bound` passed: which part did not happen. A start held by the agent's terminal not answering says that (the
  /// supervisor's own line), never "taking too long"; a status file that cannot be read is its own sentence.
  public static func timeoutReason(agent: PairingBlock.AgentState, needsServer: Bool, bridge: BridgeRead = .unhealthy, unreachable: Bool = false, helperLine: String? = nil) -> String {
    let slow = helperLine ?? OnboardingCopy.startSlow
    if unreachable { return SupervisorNotice.agentUnreachable(name: nil) }
    switch agent {
    case .running:
      guard needsServer else { return slow }
      return bridge == .unread ? OnboardingCopy.startNoStatus : OnboardingCopy.startNoServer
    case .starting: return slow
    case .notRunning(let reason): return reason ?? OnboardingCopy.startStopped
    case .claudeSignedOut: return SignInHelp.signedOutTitle
    }
  }
}
