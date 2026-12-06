import AppKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop
@testable import TalosSupervisor

/// R1-5: a quit tells the supervisor to take the SDK host's seal flag away before the app goes, whichever way the quit is decided.
/// Pure: the coordinator with hooks of the test's own (nothing quits the test process, no controller is made).
@MainActor
@Suite("Quit: the SDK host's seal flag is withdrawn", .serialized)
struct QuitWithdrawsSealTests {
  private func run(inputs: QuitPlan.Inputs) -> (reply: NSApplication.TerminateReply, withdrawn: Int) {
    var withdrawn = 0
    QuitCoordinator.shared.resetForTests()
    QuitCoordinator.shared.hooks = QuitCoordinator.Hooks(
      inputs: { inputs }, stop: {}, isStopped: { true }, reply: { _ in }, withdraw: { withdrawn += 1 })
    defer { QuitCoordinator.shared.resetForTests() }
    let reply = QuitCoordinator.shared.shouldTerminate()
    return (reply, withdrawn)
  }

  @Test func aQuitThatLeavesTheAgentRunningWithdrawsIt() {
    let r = run(inputs: QuitPlan.Inputs(hostKeepsAgent: true, sessionActive: true))
    #expect(r.reply == .terminateNow)
    #expect(r.withdrawn == 1)
  }

  @Test func aQuitThatStopsFirstWithdrawsItBeforeTheHold() {
    let r = run(inputs: QuitPlan.Inputs(hostKeepsAgent: false, sessionActive: true))
    #expect(r.withdrawn == 1, "withdrawn once, whether the quit is held or not: \(r.reply)")
  }
}
