import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A second and third message while a turn runs: each pointer is typed and entered, and Claude Code queues it. The fake draws what the
/// captures show (real-2.1.325-queued). Real private tmux; never `-L talos`.
@Suite("Pointers into a busy turn are queued", .serialized, .enabled(if: Rig.hasTmux))
struct QueuedPointerTests {
  @Test func threePointersIntoOneBusyTurnAreAllTypedAndEntered() throws {
    let r = try WorkerRig(scenario: "worker-queued.sh")
    defer { r.teardown() }
    r.mgr.startTicking()
    let ids = ["m_01JBF3V7Q8K2M4N6P8R0S2T401", "m_01JBF3V7Q8K2M4N6P8R0S2T402", "m_01JBF3V7Q8K2M4N6P8R0S2T403"]
    for (n, m) in ids.enumerated() {
      try r.wake("trip", ids: [m])
      #expect(r.wait(20) { r.typedLines.count == n + 1 }, "pointer \(n + 1): \(r.typedLines) \(r.why("trip"))\n\(r.screen())")
    }
    #expect(r.wait(10) { r.owed().until == nil })
    r.ticksPass()
    #expect(r.typedLines == Array(repeating: "trip \(PointerTyper.text)", count: 3), "\(r.typedLines)")
    #expect(r.mgr.needsYou()["trip"] == nil, "\(r.mgr.needsYou())")
  }
}
