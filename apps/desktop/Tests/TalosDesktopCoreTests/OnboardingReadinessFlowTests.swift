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

  @Test func startIsLitOnlyForAReadyClaudeRow() {
    let cases: [(ReadyFacts?, Bool)] = [
      (nil, false), (facts(found: false), false), (facts(tooOld: true), false), (facts(signedIn: false), false),
      (facts(problem: "Use your own login."), false), (facts(install: "installing"), false), (facts(), true), (facts(signedIn: nil), true),
    ]
    for (fx, lit) in cases {
      var f = at(shown)
      f.apply(.readinessFacts(fx))
      #expect(f.startEnabled == lit)
      #expect((f.apply(.startPressed) == [.startAgent]) == lit)
      #expect((f.start == .starting) == lit)
    }
  }

  @Test func theClaudeRowFollowsTheFacts() {
    var f = at(shown)
    f.apply(.readinessFacts(facts(signedIn: false)))
    #expect(f.claude == .signIn)
    f.apply(.readinessFacts(facts()))
    #expect(f.claude == .ready)
    f.apply(.readinessFacts(nil))
    #expect(f.claude == .checking, "a failed look is no data, never ready")
  }

  // MARK: install

  @Test func installIsOfferedForNotFoundAndForTooOldOnly() {
    for (fx, ok) in [(facts(found: false), true), (facts(tooOld: true), true), (facts(signedIn: false), false), (facts(), false)] {
      var f = at(shown)
      f.apply(.readinessFacts(fx))
      #expect((f.apply(.installPressed) == [.installClaude]) == ok)
    }
  }

  // MARK: sign-in

  @Test func aSignInThatEndedGoesBackToTheFactsNotStraightToStart() {
    var f = at(shown)
    f.apply(.readinessFacts(facts(signedIn: false)))
    f.apply(.signInPressed)
    #expect(f.apply(.signInEnded(success: true, message: nil)) == [.checkReadiness])
    #expect(f.signIn == .idle)
    #expect(f.step == .readiness)
    #expect(!f.startEnabled, "Start waits for the Claude row to say Ready")
  }

  @Test func aFailedSignInKeepsTheRowAndSaysWhy() {
    var f = at(shown)
    f.apply(.readinessFacts(facts(signedIn: false)))
    f.apply(.signInPressed)
    f.apply(.signInEnded(success: false, message: OnboardingCopy.signInNotYet))
    #expect(f.signIn == .failed(OnboardingCopy.signInNotYet))
    #expect(f.apply(.signInPressed) == [.startSignIn])
  }

  // MARK: start, back, phone

  @Test func backFromThePhoneStepReturnsToReadinessAndChecksClaudeAgain() {
    var f = at(shown)
    f.apply(.readinessFacts(facts()))
    f.apply(.startPressed)
    #expect(f.apply(.startPressed).isEmpty, "never a second start")
    f.apply(.agentUp(hasServer: false, thisMacPinned: true))
    #expect(f.step == .phone && f.apply(.back) == [.checkReadiness])
    #expect(f.step == .readiness && f.start == .idle)
    #expect(f.claude == .checking && !f.startEnabled, "Start waits for a fresh look")
    f.apply(.readinessFacts(facts()))
    #expect(f.startEnabled)
  }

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

  // MARK: a login in progress keeps its row

  private func signingIn() -> OnboardingFlow {
    var f = at(shown)
    f.apply(.readinessFacts(facts(signedIn: false)))
    f.apply(.signInPressed)
    return f
  }

  @Test func onlySignedInTrueEndsALogin() {
    var (f, other) = (signingIn(), signingIn())
    other.apply(.readinessFacts(facts(signedIn: true, problem: "Use your own login.")))
    #expect(other.signIn == .idle && other.claude == .attention, "a problem ends it too, and shows")
    #expect(f.apply(.readinessFacts(nil)).isEmpty && f.claude == .signIn && f.signIn == .waiting, "no data")
    f.apply(.readinessFacts(facts(signedIn: nil)))
    #expect(f.signIn == .waiting, "unknown is not signed in, even though the row would read Ready")
    #expect(f.apply(.readinessFacts(facts(signedIn: true))) == [.cancelSignIn, .checkReadiness])
    #expect(f.signIn == .idle)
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

  // MARK: the check itself cannot run

  @Test func aCheckThatCannotRunShowsAPlainFailureAndTryAgainLooksAgain() {
    var f = at(shown)
    f.apply(.readinessFailed)
    #expect(f.readFailed && !f.startEnabled)
    #expect(f.claudeRow.detail == OnboardingCopy.rowUnreadable)
    #expect(f.apply(.readinessRetry) == [.checkReadiness])
    #expect(!f.readFailed && f.claude == .checking)
  }

}
