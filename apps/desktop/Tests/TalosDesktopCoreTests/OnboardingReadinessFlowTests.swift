import Foundation
import Testing

@testable import TalosDesktopCore

/// The one readiness screen that replaces the separate Sign in and Starting Talos steps: Claude, and a Start that is lit only when the Claude row is Ready.
@Suite("Onboarding readiness screen")
struct OnboardingReadinessFlowTests {
  private func at(_ events: [OnboardingFlow.Event]) -> OnboardingFlow {
    var f = OnboardingFlow()
    for e in events { f.apply(e) }
    return f
  }

  private func facts(problem: String? = nil, code: String? = nil, signedIn: Bool? = true, checked: Bool? = nil) -> ReadyFacts {
    ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: signedIn, problem: problem, problemCode: code, checked: checked))
  }

  private let shown: [OnboardingFlow.Event] = [.getStarted, .downloadDone]

  @Test func talosStartsByItselfOnceAndOnlyWithAConfirmedSignIn() {
    let confirmed = facts(checked: true)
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

  /// Claude's server answers for the free account too: that must not end the sign-in with the other one.
  @Test func aFreeAccountIsLeftForAnotherByANewSignIn() {
    let free = facts(problem: "free", code: "not a paid plan", checked: true)
    var f = at(shown + [.readinessFacts(free)])
    #expect(f.offersOtherAccount && f.apply(.signInPressed) == [.startSignIn] && f.signInAgain)
    #expect(f.apply(.readinessFacts(free)).isEmpty && f.signIn == .waiting)
    f.apply(.signInEnded(success: true, message: nil))
    f.apply(.readinessFacts(facts()))
    #expect(f.startEnabled)
  }

  /// Nobody can confirm the sign-in (a blocked site, a plan whose limits never come): Start works all along, and a new sign-in is offered after three looks with internet, never without it.
  @Test func anUncheckedAccountCanStartAndIsOfferedANewSignInAfterThreeLooks() {
    var f = at(shown + [.readinessFacts(facts())])
    for online in [true, true, false, false] { f.apply(.accountUnchecked(online: online)) }
    #expect(f.checksAccount && !f.offersSignInAgain && f.startEnabled && f.apply(.readinessRetry) == [.checkReadiness])
    f.apply(.accountUnchecked(online: true))
    #expect(!f.checksAccount && f.offersSignInAgain && f.startEnabled && !f.startsByItself)
    f.apply(.readinessFacts(facts(checked: true)))
    #expect(f.startsByItself && !f.offersSignInAgain)
  }

  /// The old Mac is cut off right after Start: a saved sign-in that may have run out holds it, and does not end the new login either.
  @Test func beforeTakingOverASavedSignInHasToBeProven() {
    var f = OnboardingFlow(restored: true)
    for e in shown + [.readinessFacts(facts(problem: "unread", code: "no account report", signedIn: nil))] { f.apply(e) }
    #expect(f.claude == .attention && f.apply(.startAnyway).isEmpty, "no known sign-in: nothing cuts the old Mac off")
    f.apply(.readinessFacts(facts()))
    #expect(f.apply(.startPressed).isEmpty && f.apply(.signInPressed) == [.startSignIn])
    #expect(f.apply(.readinessFacts(facts())).isEmpty && f.signIn == .waiting)
    f.apply(.signInEnded(success: true, message: nil))
    f.apply(.readinessFacts(facts()))
    #expect(f.apply(.startPressed) == [.askServer])
  }
}
