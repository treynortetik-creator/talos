import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Idle parking never closes a terminal that holds text the owner typed and has not sent: the park would lose it. The same check as
/// the cap's (`WorkerCapOwnerTests`): a draft in the input box, by its colours, holds the park. Private tmux and the fake claude only.
@Suite("Idle parking spares an unsent draft", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerIdleDraftTests {
  @Test func aDraftInTheInputBoxHoldsTheIdleParkUntilItIsCleared() throws {
    let r = try WorkerRig(scenario: "review-worker.sh", extraEnv: ["FAKE_RV_ECHO_BOX": "1"])
    defer { r.teardown() }
    r.manager(idle: WorkerRig.noIdleLimit)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    r.ownerTypes("half a thought")
    #expect(r.wait(5) { r.screen().contains("half a thought") }, "the draft never showed: \(r.screen())")
    r.ticksPass(1)  // the manager has seen the draft (the screen change is the owner's last activity)
    r.startIdleLimit(2)
    #expect(r.staysUp(for: 7, "parked with the owner's unsent draft in the box"), "more than three times the idle limit")
    r.ownerBackspaces("half a thought".count)
    #expect(r.wait(5) { !r.screen().contains("half a thought") }, "the draft never cleared: \(r.screen())")
    #expect(r.wait(15) { r.state("trip") == "parked" }, "control: with the box empty it parks: \(r.why("trip"))")
  }
}
