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

  @Test func theBlockSaysItPlainlyAndNamesNoCommand() throws {
    let m = try #require(PairingBlock.message(for: .notRunning(reason: "The agent couldn't start: claude was not found.")))
    #expect(m.title == "Talos isn't running on this Mac yet")
    #expect(m.body.hasPrefix("The agent couldn't start: claude was not found."))
    #expect(PairingBlock.message(for: .proceed) == nil)
    for t in [m.title, m.body, SignInHelp.startingTitle, SignInHelp.startingBody, SignInHelp.startTalos, SignInHelp.tryAgain, OnboardingCopy.pairNoAgent] {
      #expect(OnboardingCopy.forbiddenWords(in: t).isEmpty && MacWords.forbiddenWords(in: t).isEmpty, "\(t)")
    }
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

  // MARK: the menu and the words

  @Test func connectAPhoneIsInTheMenuOnlyOnceSetupIsDone() {
    #expect(StatusMenuModel.connectPhoneTitle(setupDone: true) == "Connect a phone\u{2026}")
    #expect(StatusMenuModel.connectPhoneTitle(setupDone: false) == nil)
    #expect(MacWords.outsideAdvanced.contains(MacWords.connectAPhone), "held by the owner-words guard")
    #expect(MacWords.forbiddenWords(in: MacWords.connectAPhone).isEmpty)
  }
}
