import Foundation
import Testing

@testable import TalosDesktopCore

/// The agent starts BEFORE pairing is offered (install review F, S4): after sign-in the flow starts Talos and waits; only a Talos that
/// runs (and, with a server, is connected to it) moves on to this Mac's own chat window, and only a signed-in chat window moves on to the
/// phone. A start that fails stays on its own screen with the reason.
@Suite("Onboarding start flow")
struct OnboardingStartFlowTests {
  private func at(_ events: [OnboardingFlow.Event]) -> OnboardingFlow {
    var f = OnboardingFlow()
    for e in events { f.apply(e) }
    return f
  }

  private let claudeReady = ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: true))
  private var toStart: [OnboardingFlow.Event] { [.getStarted, .downloadDone, .readinessFacts(claudeReady), .startPressed] }

  @Test func startStartsTalosAndOffersNoPairingYet() {
    var f = at([.getStarted, .downloadDone, .readinessFacts(claudeReady)])
    #expect(f.apply(.startPressed) == [.startAgent])
    #expect(f.step == .readiness && f.start == .starting)
    // nothing about pairing is offered or accepted while Talos is starting
    #expect(f.apply(.choosePhone).isEmpty)
    #expect(f.apply(.chooseThisMacOnly).isEmpty)
    #expect(f.step == .readiness)
  }

  @Test func afterSignInStartWaitsForTheFactsThenTheSameStartRuns() {
    let out = ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: false))
    var f = at([.getStarted, .downloadDone, .readinessFacts(out), .signInPressed])
    #expect(f.apply(.signInEnded(success: true, message: nil)) == [.checkReadiness])
    #expect(f.apply(.startPressed).isEmpty)
    f.apply(.readinessFacts(claudeReady))
    #expect(f.apply(.startPressed) == [.startAgent])
    #expect(f.step == .readiness)
  }

  @Test func theBarMovesToTheLastStepOnceTalosIsUpAndThisMacConnects() {
    var f = at(toStart)
    #expect(f.stepNumber == 2 && f.segments == [.done, .current, .todo] && f.isActive, "Starting Talos is on the readiness screen now")
    f.apply(.agentUp(hasServer: true, thisMacPinned: false))
    #expect(f.step == .thisMac && f.stepNumber == 3 && f.isActive)
  }

  @Test func withAServerAndAnUnconnectedChatWindowThisMacIsConnectedFirst() {
    var f = at(toStart)
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: false)) == [.startMacPairing])
    #expect(f.step == .thisMac && f.mac == .working)
    #expect(f.phoneLinkAvailable)
    // the phone is still not offered
    #expect(f.apply(.choosePhone).isEmpty)
    #expect(f.step == .thisMac)
  }

  @Test func aChatWindowThatIsAlreadySignedInGoesStraightToThePhoneChoice() {
    var f = at(toStart)
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: true)).isEmpty)
    #expect(f.step == .phone && f.phoneLinkAvailable)
  }

  @Test func withNoServerThereIsNothingToConnectAndThePhoneChoiceEndsSetup() {
    var f = at(toStart)
    #expect(f.apply(.agentUp(hasServer: false, thisMacPinned: false)).isEmpty)
    #expect(f.step == .phone && !f.phoneLinkAvailable)
    #expect(f.apply(.choosePhone) == [.finish])
  }

  @Test func thisMacConnectedMovesToThePhoneChoiceAndNotBefore() {
    var f = at(toStart + [.agentUp(hasServer: true, thisMacPinned: false)])
    #expect(f.apply(.macPaired).isEmpty)
    #expect(f.step == .phone)
    // a late answer after the step was left changes nothing
    #expect(f.apply(.macFailed("late")).isEmpty)
    #expect(f.step == .phone)
  }

  @Test func aFailedThisMacStaysAndTryAgainStartsANewOne() {
    var f = at(toStart + [.agentUp(hasServer: true, thisMacPinned: false), .macFailed("no")])
    #expect(f.step == .thisMac && f.mac == .failed("no"))
    #expect(f.apply(.macTryAgain) == [.startMacPairing])
    #expect(f.mac == .working)
    #expect(f.apply(.macTryAgain).isEmpty, "Try again is only for a failed try")
  }

  @Test func aFailedStartStaysOnItsOwnScreenWithTheReasonAndStartAgainStartsAgain() {
    var f = at(toStart)
    #expect(f.apply(.agentFailed("Talos stopped before it was ready.")).isEmpty)
    #expect(f.step == .readiness && f.start == .failed("Talos stopped before it was ready."))
    #expect(f.apply(.startAgainPressed) == [.startAgent])
    #expect(f.start == .starting)
    #expect(f.apply(.startAgainPressed).isEmpty, "Start again is only for a failed start")
  }

  @Test func aSignInRefusalOfTheStartShowsTheClaudeSignInRowNotAFailedStart() {
    var f = at(toStart)
    #expect(f.apply(.agentNeedsSignIn).isEmpty)
    #expect(f.step == .readiness && f.start == .idle && f.claude == .signIn)
    #expect(f.apply(.signInPressed) == [.startSignIn], "the row's own Sign in button works")
    var late = at(toStart + [.agentUp(hasServer: false, thisMacPinned: true)])
    #expect(late.apply(.agentNeedsSignIn).isEmpty && late.step == .phone, "late news from another step is ignored")
  }

  @Test func lateStartNewsFromAnotherStepIsIgnored() {
    var f = at(toStart + [.agentUp(hasServer: false, thisMacPinned: true)])
    #expect(f.step == .phone)
    #expect(f.apply(.agentFailed("late")).isEmpty && f.step == .phone)
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: false)).isEmpty && f.step == .phone)
  }

  @Test func backFromThePhoneChoiceThenStartAgainStartsTalosAgainAndSkipsWhatIsDone() {
    var f = at(toStart + [.agentUp(hasServer: true, thisMacPinned: true), .back, .readinessFacts(claudeReady)])
    #expect(f.step == .readiness && f.startEnabled)
    #expect(f.apply(.startPressed) == [.startAgent])
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: true)).isEmpty)
    #expect(f.step == .phone)
  }

  @Test func theStartAndThisMacStepsAreSetupInProgress() {
    #expect(at(toStart).isActive)
    #expect(at(toStart + [.agentFailed("x")]).isActive)
    #expect(at(toStart + [.agentUp(hasServer: true, thisMacPinned: false)]).isActive)
  }
}

@Suite("Agent start wait")
struct AgentStartWaitTests {
  @Test func upOnlyWhenTheAgentRunsAndTheServerIsReachedIfThereIsOne() {
    #expect(AgentStartWait.verdict(agent: .running, bridgeOnline: false, needsServer: false) == .up)
    #expect(AgentStartWait.verdict(agent: .running, bridgeOnline: true, needsServer: true) == .up)
    #expect(AgentStartWait.verdict(agent: .running, bridgeOnline: false, needsServer: true) == .waiting)
  }

  @Test func startingWaits() {
    #expect(AgentStartWait.verdict(agent: .starting, bridgeOnline: true, needsServer: true) == .waiting)
  }

  @Test func notRunningWaitsUntilItSaysWhyThenFailsWithItsOwnSentence() {
    // right after Start the supervisor can still read "not running" with no reason
    #expect(AgentStartWait.verdict(agent: .notRunning(reason: nil), bridgeOnline: false, needsServer: false) == .waiting)
    #expect(
      AgentStartWait.verdict(agent: .notRunning(reason: "Another agent is already using this account."), bridgeOnline: false, needsServer: false)
        == .failed("Another agent is already using this account."))
  }

  @Test func whenTheTimeIsUpTheReasonSaysWhichPartDidNotHappen() {
    #expect(AgentStartWait.timeoutReason(agent: .running, needsServer: true) == OnboardingCopy.startNoServer)
    #expect(AgentStartWait.timeoutReason(agent: .starting, needsServer: true) == OnboardingCopy.startSlow)
    #expect(AgentStartWait.timeoutReason(agent: .notRunning(reason: nil), needsServer: false) == OnboardingCopy.startStopped)
  }

  @Test func aStatusThatCannotBeReadHasItsOwnSentenceNeverCantReachYourServer() {
    #expect(AgentStartWait.timeoutReason(agent: .running, needsServer: true, bridge: .unread) == OnboardingCopy.startNoStatus)
    #expect(AgentStartWait.timeoutReason(agent: .running, needsServer: true, bridge: .unhealthy) == OnboardingCopy.startNoServer)
    #expect(OnboardingCopy.startNoStatus != OnboardingCopy.startNoServer)
  }

  @Test func aStartHeldByTheTerminalNotAnsweringSaysThatAndNotTakingTooLong() {
    let s = AgentStartWait.timeoutReason(agent: .starting, needsServer: false, unreachable: true)
    #expect(s == SupervisorNotice.agentUnreachable(name: nil) && s != OnboardingCopy.startSlow)
  }

  private func status(connected: Bool = true, updated: Date, started: Date?) -> Data {
    let f = ISO8601DateFormatter()
    let st = started.map { ",\"started_at\":\"\(f.string(from: $0))\"" } ?? ""
    let json = """
      {"v":1,"pid":\(getpid()),"mode":"live","relay":{"connected":\(connected),"last_connect_at":null,"last_close_code":null},
       "queue_depth":0,"permission_relay":false,"updated_at":"\(f.string(from: updated))"\(st)}
      """
    return Data(json.utf8)
  }

  @Test func theWaitReadsUnreadUnhealthyAndHealthyApart() {
    let now = Date()
    #expect(AgentStartWait.bridgeRead(nil, now: now, notBefore: nil) == .unread)
    #expect(AgentStartWait.bridgeRead(Data("{ torn".utf8), now: now, notBefore: nil) == .unread)
    #expect(AgentStartWait.bridgeRead(status(updated: now, started: now), now: now, notBefore: nil) == .healthy)
    #expect(AgentStartWait.bridgeRead(status(connected: false, updated: now, started: now), now: now, notBefore: nil) == .unhealthy)
  }

  @Test func aStatusFromABridgeThatStartedBeforeThisStartIsNotThisStartsBridge() {
    let now = Date()
    let old = now.addingTimeInterval(-300)
    #expect(AgentStartWait.bridgeRead(status(updated: now, started: old), now: now, notBefore: now.addingTimeInterval(-10)) == .unhealthy)
    #expect(AgentStartWait.bridgeRead(status(updated: now, started: now), now: now, notBefore: now.addingTimeInterval(-10)) == .healthy)
    #expect(AgentStartWait.bridgeRead(status(updated: now, started: old), now: now, notBefore: nil) == .healthy, "no start of ours: any live bridge counts")
  }

  @Test func anotherUsersProcessStillCountsAsAlive() {
    // pid 1 (launchd) is not ours: kill(1, 0) is EPERM, which is alive
    #expect(BridgeStatus.processAlive(1))
    #expect(!BridgeStatus.processAlive(2_147_000_000))
  }

  @Test func theWordsNeverNameTheInsides() {
    for s in [OnboardingCopy.startNoServer, OnboardingCopy.startSlow, OnboardingCopy.startStopped, OnboardingCopy.startClosed] {
      #expect(OnboardingCopy.forbiddenWords(in: s).isEmpty, "\(s)")
    }
  }
}
