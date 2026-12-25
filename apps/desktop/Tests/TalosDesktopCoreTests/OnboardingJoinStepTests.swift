import Foundation
import Testing

@testable import TalosDesktopCore

/// "Join a server" on the phone step of first setup.
@Suite("Onboarding flow: join a server")
struct OnboardingJoinStepTests {
  private func atPhone() -> OnboardingFlow {
    var f = OnboardingFlow()
    for e in [OnboardingFlow.Event.getStarted, .downloadDone, .readinessFacts(ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: true))), .startPressed, .agentUp(hasServer: false, thisMacPinned: true)] { f.apply(e) }
    return f
  }

  @Test func theChoiceOpensTheJoinStepAndStartsNothing() {
    var f = atPhone()
    #expect(f.step == .phone)
    #expect(f.apply(.chooseJoin) == [])
    #expect(f.step == .join)
    #expect(f.stepNumber == 3)
    #expect(f.isActive)
  }

  @Test func startTalosRestartsTheAgentOntoTheNewServerAndGoesOnFromStartingTalos() {
    var f = atPhone()
    f.apply(.chooseJoin)
    #expect(f.apply(.joinDone) == [.restartAgent, .startAgent])
    #expect(f.step == .readiness && f.start == .starting)
    // then as for a Mac that had a server from the start: this Mac's chat window, then the phone
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: false)) == [.offerMacConnect])
    #expect(f.step == .thisMac)
    f.apply(.macPaired)
    #expect(f.step == .phone && f.phoneLinkAvailable)
    #expect(!f.offersJoinChoice)  // a server is joined: the phone step is two cards
    #expect(atPhone().offersJoinChoice)
  }

  @Test func aRestartThatFailsOffersStartAgainLikeAnyStart() {
    var f = atPhone()
    f.apply(.chooseJoin)
    f.apply(.joinDone)
    f.apply(.agentFailed("It did not come up."))
    #expect(f.start == .failed("It did not come up."))
    #expect(f.apply(.startAgainPressed) == [.startAgent])
  }

}
