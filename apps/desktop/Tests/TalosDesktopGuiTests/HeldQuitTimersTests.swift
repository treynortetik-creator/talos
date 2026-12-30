import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop
@testable import TalosSupervisor

@MainActor
@Suite("Held quit: timers keep firing in the modal loop", .serialized)
struct HeldQuitTimersTests {
  static func joinCommonModes() {
    for m in [RunLoop.Mode.modalPanel, .eventTracking] { CFRunLoopAddCommonMode(CFRunLoopGetMain(), CFRunLoopMode(m.rawValue as CFString)) }
  }

  private func spin(_ seconds: Double, mode: RunLoop.Mode = .modalPanel) {
    Self.joinCommonModes()
    let until = Date().addingTimeInterval(seconds)
    while Date() < until { RunLoop.main.run(mode: mode, before: min(until, Date().addingTimeInterval(0.05))) }
  }

  @Test func aHeldQuitEndsInTheModalPanelLoopOnceTheStopIsDone() {
    Self.joinCommonModes()
    let q = QuitCoordinator.shared
    q.resetForTests()
    defer { q.resetForTests() }
    var stopped = false
    var replies: [Bool] = []
    q.hooks = QuitCoordinator.Hooks(
      inputs: { QuitPlan.Inputs(hostKeepsAgent: false, sessionActive: true) },
      stop: {}, isStopped: { stopped }, reply: { replies.append($0) })
    #expect(q.shouldTerminate() == .terminateLater)
    spin(0.3)  // timing-ok: the stop is not done yet; the quit must still be held (one poll is 0.2 s)
    #expect(replies.isEmpty)
    stopped = true
    let began = Date()
    while replies.isEmpty, Date().timeIntervalSince(began) < 5 { spin(0.1) }  // timing-ok: the poll is 0.2 s; 5 s is the ceiling
    #expect(replies == [true], "the held quit never ended in the modal-panel loop")
  }
}
