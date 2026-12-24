import Foundation
import Testing
@testable import TalosDesktopCore

/// Connecting a device follows the supervisor's phase, and the status menu's "Connect a phone…" appears only once setup is done.
@Suite("Pairing block and phone menu")
struct PairingBlockTests {
  // MARK: the pairing block follows the supervisor

  @Test func aRunningAgentIsNeverBlocked() {
    #expect(PairingBlock.decide(.running) == .proceed)
    #expect(PairingBlock.decide(nil) == .proceed, "cannot tell: never block")
    #expect(PairingBlock.decide(.starting) == .starting)
    #expect(PairingBlock.decide(.notRunning(reason: nil)) == .notRunning(reason: nil))
    #expect(PairingBlock.decide(.notRunning(reason: "The agent couldn't start.")) == .notRunning(reason: "The agent couldn't start."))
  }

  @Test func startWaitsOnThePhaseUpToTheBound() {
    final class Seq: @unchecked Sendable {
      var answers: [PairingBlock.AgentState]
      var calls = 0
      var slept: TimeInterval = 0
      init(_ a: [PairingBlock.AgentState]) { answers = a }
      func next() -> PairingBlock.AgentState { calls += 1; return answers.count > 1 ? answers.removeFirst() : answers[0] }
    }
    // comes up on the 4th look
    let up = Seq([.notRunning(reason: nil), .starting, .starting, .running])
    #expect(PairingBlock.waitForRunning(poll: up.next, bound: 30, interval: 1, sleep: { up.slept += $0 }) == .running)
    #expect(up.slept == 3)
    // never comes up: stops at the bound with the last answer
    let never = Seq([.starting])
    #expect(PairingBlock.waitForRunning(poll: never.next, bound: 5, interval: 1, sleep: { never.slept += $0 }) == .starting)
    #expect(never.slept == 5)
    // a start that failed says why at once
    let failed = Seq([.notRunning(reason: nil), .notRunning(reason: "The agent couldn't start.")])
    #expect(PairingBlock.waitForRunning(poll: failed.next, bound: 30, interval: 1, sleep: { failed.slept += $0 }) == .notRunning(reason: "The agent couldn't start."))
    #expect(failed.slept == 1)
  }

  @Test func claudeNotSignedInIsWhatGetsSaidNeverThatTalosIsNotRunning() {
    for state in [PairingBlock.AgentState.starting, .notRunning(reason: nil), .notRunning(reason: "The agent couldn't start.")] {
      #expect(PairingBlock.decide(state.behindSignIn(true)) == .claudeSignedOut)
      #expect(PairingBlock.decide(state.behindSignIn(false)) == PairingBlock.decide(state))
    }
    #expect(PairingBlock.decide(PairingBlock.AgentState.running.behindSignIn(true)) == .proceed)
    #expect(PairingBlock.message(for: .claudeSignedOut)?.title == "Claude isn't signed in")
    // a start pressed earlier ends at once: it will not come up by waiting
    var slept = 0.0
    #expect(PairingBlock.waitForRunning(poll: { .claudeSignedOut }, bound: 30, interval: 1, sleep: { slept += $0 }) == .claudeSignedOut)
    #expect(slept == 0)
  }

  // MARK: the menu and the words

}
