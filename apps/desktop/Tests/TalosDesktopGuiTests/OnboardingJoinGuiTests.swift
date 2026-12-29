import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

final class JoinCalls: @unchecked Sendable {
  private let lock = NSLock()
  private var _runs: [(host: String, replace: Bool)] = []
  private var answers: [JoinRun]
  init(_ answers: [JoinRun]) { self.answers = answers }
  var runs: [(host: String, replace: Bool)] { lock.withLock { _runs } }
  func next() -> JoinRun { lock.withLock { answers.isEmpty ? JoinRun(outcome: .unreadable, details: "none left") : answers.removeFirst() } }
  func ran(_ host: String, _ replace: Bool) { lock.withLock { _runs.append((host, replace)) } }
}

@MainActor
final class JoinWorld {
  var hasServerAtLaunch = false
  var addressChanges = 0
  var restarts = 0
  var hostedMainRunning = false
  var scrubbed: [[String]] = []
  var copied: [String] = []
  var logs: [String] = []
  var env: String?
}

private let code = "AbCdEfGhIjKlMnOpQrSt_-"
private let link = "https://relay.example.com/join#c=" + code
private func ok(_ host: String = "relay.example.com") -> JoinRun { JoinRun(outcome: .joined(host: host, fp: "x"), details: "Join \(host)\nExit code 0") }

@Suite("Onboarding: join a server", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingJoinGuiTests {
  func home() -> String {
    (TestTemp.base as NSString).appendingPathComponent("talos-ob-join-" + UUID().uuidString.prefix(8))
  }

  func make(_ answers: [JoinRun], env: String? = nil, existingServer: Bool = true) -> (OnboardingCoordinator, JoinCalls, JoinWorld, Counts, String) {
    let calls = JoinCalls(answers)
    let w = JoinWorld()
    w.env = env
    w.hasServerAtLaunch = existingServer
    let c = Counts()
    let h = home()
    var d = OnboardingCoordinator.Deps(pairing: FakePairing())
    d.home = h
    d.provision = { _, _, _ in .ok }
    d.checkSignIn = { .init(claude: nil, env: [:], signedIn: true) }
    d.readFacts = { .fake() }
    d.startTalos = { needsServer in
      c.agentStarts += 1
      c.startNeedsServer.append(needsServer)
      return nil
    }
    d.macPairing = c.mac
    d.thisMacPinned = { true }
    d.hasRelay = { w.hasServerAtLaunch || w.addressChanges > 0 }
    d.restartAgent = { w.restarts += 1 }
    d.showTalos = { c.shown += 1 }
    d.requestHello = { c.hellos.append($0) }
    d.closeWindow = { c.closed += 1 }
    d.readyHold = 0.05
    d.join = JoinServerModel.Deps(
      join: { plan, replace in
        calls.ran(plan.host, replace)
        return calls.next()
      },
      undo: { calls.next() }, discard: { calls.next() },
      addressChanged: { w.addressChanges += 1 }, bridgeEnv: { w.env }, copy: { w.copied.append($0) }, log: { w.logs.append($0) },
      scrubPasteboard: { w.scrubbed.append($0) }, hostedMainRunning: { w.hostedMainRunning })
    let co = OnboardingCoordinator(deps: d)
    // The late-join cases exercise a Mac whose old server configuration was removed before Start.
    w.hasServerAtLaunch = false
    pressStartWhenLit(co)
    return (co, calls, w, c, h)
  }

  func atJoin(_ co: OnboardingCoordinator) async {
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    co.actions.chooseJoin()
  }

  @Test func copyDetailsAfterJoinFailureHidesTheInvite() async {
    for outcome in [JoinOutcome.timedOut, .unreadable] {
      let details = JoinRedact.text("Join relay.example.com\nExit code 1\nOutput:\nbad \(code)\nhttps://relay.example.com/join#c=\(code)", secrets: [code])
      let (co, _, w, c, h) = make([JoinRun(outcome: outcome, details: details)])
      defer { try? FileManager.default.removeItem(atPath: h) }
      await atJoin(co)
      co.join.edit(link)
      co.join.send(.join)
      #expect(await pumpUntil(5) { if case .trouble = co.join.screen.phase { return true } else { return false } })
      co.join.copyDetails()
      #expect(w.copied.count == 1 && co.join.copied)
      #expect(!w.copied[0].contains(code), "Copy details must never hold the code")
      #expect(w.copied[0].contains("relay.example.com"))
      #expect(w.addressChanges == 0 && c.agentStarts == 1)
    }
  }

  @Test func switchingAsksFirstAndOnlyAYesRunsAgainWithReplace() async {
    let why = "This Mac is already connected to a.example.com. Switching it to relay.example.com disconnects it from there."
    let (co, calls, w, _, h) = make([
      JoinRun(outcome: .needsReplace(currentHost: "a.example.com", why: why), details: ""), ok(),
    ])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .askReplace(why: why, currentHost: "a.example.com") })
    #expect(calls.runs.map(\.replace) == [false] && w.addressChanges == 0)  // nothing changed while asking
    co.join.send(.replaceYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .joined(host: "relay.example.com") })
    #expect(calls.runs.map(\.replace) == [false, true])
    #expect(w.addressChanges == 1)
    #expect(!w.logs.isEmpty && w.logs.allSatisfy { !$0.contains(code) })
  }
}
