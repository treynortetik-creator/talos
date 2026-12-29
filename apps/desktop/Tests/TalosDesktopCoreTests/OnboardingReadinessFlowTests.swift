import Foundation
import Testing

@testable import TalosDesktopCore

/// The one readiness screen that replaces the separate Sign in and Starting Talos steps: Claude, and a Start that is
/// lit only when the Claude row is Ready.
@Suite("Onboarding readiness screen")
struct OnboardingReadinessFlowTests {
  private func at(_ events: [OnboardingFlow.Event]) -> OnboardingFlow {
    var f = OnboardingFlow()
    for e in events { f.apply(e) }
    return f
  }

  private func facts(found: Bool = true, tooOld: Bool? = false, install: String? = nil, signedIn: Bool? = true, problem: String? = nil) -> ReadyFacts {
    ReadyFacts(
      claude: .init(found: found, version: found ? "2.2.0" : nil, tooOld: tooOld, installPhase: install),
      account: .init(signedIn: signedIn, planLabel: nil, problem: problem))
  }

  private let shown: [OnboardingFlow.Event] = [.getStarted, .downloadDone]

  @Test func talosStartsByItselfOnceAndOnlyWithAConfirmedSignIn() {
    var confirmed = facts()
    confirmed.account?.checked = true
    var (f, unsure, moved) = (at(shown), at(shown), OnboardingFlow(restored: true))
    unsure.apply(.readinessFacts(facts()))
    for e in shown + [.readinessFacts(confirmed)] { moved.apply(e) }
    #expect(!unsure.startsByItself && !moved.startsByItself, "nobody confirmed it; or the press cuts the old Mac off")
    f.apply(.readinessFacts(confirmed))
    #expect(f.apply(.startByItself) == [.startAgentSoon] && f.start == .starting)
    #expect(f.apply(.stopStart) == [.stopAgent] && f.apply(.stopStart).isEmpty)
    var refused = f
    #expect(refused.apply(.startStopped(false)) == [.startAgent], "it still comes up")
    f.apply(.startStopped(true))
    f.apply(.readinessFacts(confirmed))
    #expect(f.start == .idle && f.apply(.startByItself).isEmpty && f.startEnabled, "after a Stop only a press starts it")
  }

  /// The old Mac is cut off right after Start: a saved sign-in that may have run out holds it, and does not end the new login either.
  @Test func beforeTakingOverASavedSignInHasToBeProven() {
    var f = OnboardingFlow(restored: true)
    for e in [OnboardingFlow.Event.getStarted, .downloadDone, .readinessFacts(facts())] { f.apply(e) }
    #expect(f.apply(.startPressed).isEmpty && f.apply(.signInPressed) == [.startSignIn])
    #expect(f.apply(.readinessFacts(facts())).isEmpty && f.signIn == .waiting)
    f.apply(.signInEnded(success: true, message: nil))
    f.apply(.readinessFacts(facts()))
    #expect(f.apply(.startPressed) == [.askServer])
  }
}
