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

  @Test func withAServerAndAnUnconnectedChatWindowThisMacIsConnectedFirst() {
    var f = at(toStart)
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: false)) == [.offerMacConnect])
    #expect(f.step == .thisMac && f.mac == .offer)
    #expect(f.phoneLinkAvailable)
    // the phone is still not offered
    #expect(f.apply(.choosePhone).isEmpty)
    #expect(f.step == .thisMac)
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
