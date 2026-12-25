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

  @Test func withAServerAndAnUnconnectedChatWindowThisMacIsConnectedFirst() {
    var f = at(toStart)
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: false)) == [.offerMacConnect])
    #expect(f.step == .thisMac && f.mac == .offer)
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
    #expect(f.apply(.choosePhone).isEmpty && f.step == .awake)
  }

  @Test func aFailedThisMacStaysAndTryAgainStartsANewOne() {
    var f = at(toStart + [.agentUp(hasServer: true, thisMacPinned: false), .macFailed("no")])
    #expect(f.step == .thisMac && f.mac == .failed("no"))
    #expect(f.apply(.macTryAgain) == [.offerMacConnect], "never pressed: the button comes back")
    f.apply(.connectMacPressed)
    f.apply(.macFailed("no"))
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

}

@Suite("Agent start wait")
struct AgentStartWaitTests {
  @Test func upOnlyWhenTheAgentRunsAndTheServerIsReachedIfThereIsOne() {
    #expect(AgentStartWait.verdict(agent: .running, bridgeOnline: false, needsServer: false) == .up)
    #expect(AgentStartWait.verdict(agent: .running, bridgeOnline: true, needsServer: true) == .up)
    #expect(AgentStartWait.verdict(agent: .running, bridgeOnline: false, needsServer: true) == .waiting)
  }

  @Test func notRunningWaitsUntilItSaysWhyThenFailsWithItsOwnSentence() {
    // right after Start the supervisor can still read "not running" with no reason
    #expect(AgentStartWait.verdict(agent: .notRunning(reason: nil), bridgeOnline: false, needsServer: false) == .waiting)
    #expect(
      AgentStartWait.verdict(agent: .notRunning(reason: "Another agent is already using this account."), bridgeOnline: false, needsServer: false)
        == .failed("Another agent is already using this account."))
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

  @Test func aStatusFromABridgeThatStartedBeforeThisStartIsNotThisStartsBridge() {
    let now = Date()
    let old = now.addingTimeInterval(-300)
    #expect(AgentStartWait.bridgeRead(status(updated: now, started: old), now: now, notBefore: now.addingTimeInterval(-10)) == .unhealthy)
    #expect(AgentStartWait.bridgeRead(status(updated: now, started: now), now: now, notBefore: now.addingTimeInterval(-10)) == .healthy)
    #expect(AgentStartWait.bridgeRead(status(updated: now, started: old), now: now, notBefore: nil) == .healthy, "no start of ours: any live bridge counts")
  }

}
