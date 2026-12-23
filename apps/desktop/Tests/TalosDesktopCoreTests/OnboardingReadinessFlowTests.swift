import Foundation
import Testing

@testable import TalosDesktopCore

/// The one readiness screen that replaces the separate Sign in and Starting Talos steps: Claude, Phone, Folder, and a Start that is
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

  @Test func aFinishedInstallLeadsToTheNextRowState() {
    var f = at(shown)
    f.apply(.readinessFacts(facts(found: false)))
    f.apply(.installPressed)
    f.apply(.readinessFacts(facts(signedIn: false)))
    #expect(f.claude == .signIn)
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

  @Test func startThenTheAgentComesUp() {
    var f = at(shown)
    f.apply(.readinessFacts(facts()))
    f.apply(.startPressed)
    #expect(f.apply(.startPressed).isEmpty, "never a second start")
    f.apply(.agentUp(hasServer: false, thisMacPinned: true))
    #expect(f.step == .phone)
  }

  @Test func aFailedStartStaysOnTheScreenAndStartAgainRetries() {
    var f = at(shown)
    f.apply(.readinessFacts(facts()))
    f.apply(.startPressed)
    f.apply(.agentFailed("Talos stopped."))
    #expect(f.step == .readiness && f.start == .failed("Talos stopped."))
    #expect(f.apply(.startAgainPressed) == [.startAgent])
    #expect(f.start == .starting)
  }

  @Test func backFromThePhoneStepReturnsToReadinessAndChecksClaudeAgain() {
    var f = at(shown)
    f.apply(.readinessFacts(facts()))
    f.apply(.startPressed)
    f.apply(.agentUp(hasServer: false, thisMacPinned: true))
    #expect(f.apply(.back) == [.checkReadiness])
    #expect(f.step == .readiness && f.start == .idle)
    #expect(f.claude == .checking && !f.startEnabled, "Start waits for a fresh look")
    f.apply(.readinessFacts(facts()))
    #expect(f.startEnabled)
  }

  // MARK: a login in progress keeps its row

  private func signingIn() -> OnboardingFlow {
    var f = at(shown)
    f.apply(.readinessFacts(facts(signedIn: false)))
    f.apply(.signInPressed)
    return f
  }

  @Test func aNoDataReadMidLoginKeepsTheSignInRow() {
    var f = signingIn()
    #expect(f.apply(.readinessFacts(nil)).isEmpty)
    #expect(f.claude == .signIn && f.signIn == .waiting)
  }

  @Test func onlySignedInTrueEndsALogin() {
    var f = signingIn()
    f.apply(.readinessFacts(facts(signedIn: nil)))
    #expect(f.signIn == .waiting, "unknown is not signed in, even though the row would read Ready")
    #expect(f.apply(.readinessFacts(facts(signedIn: true))) == [.cancelSignIn, .checkReadiness])
    #expect(f.signIn == .idle)
  }

  @Test func signedInWithAProblemEndsTheLoginAndShowsTheProblem() {
    var f = signingIn()
    f.apply(.readinessFacts(facts(signedIn: true, problem: "Use your own login.")))
    #expect(f.signIn == .idle && f.claude == .attention)
  }

  // MARK: the check itself cannot run

  @Test func aCheckThatCannotRunShowsAPlainFailureAndTryAgainLooksAgain() {
    var f = at(shown)
    f.apply(.readinessFailed)
    #expect(f.readFailed && !f.startEnabled)
    #expect(f.readinessRows[0].detail == OnboardingCopy.rowUnreadable)
    #expect(f.apply(.readinessRetry) == [.checkReadiness])
    #expect(!f.readFailed && f.claude == .checking)
  }

}
