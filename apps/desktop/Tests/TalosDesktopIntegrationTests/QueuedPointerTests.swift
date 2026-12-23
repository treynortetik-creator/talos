import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A second and third message to a thread whose session is in a turn: each pointer is typed and entered, and Claude Code queues it
/// (real-2.1.325-queued). The fake draws exactly what those captures show: the dim "Press up to edit queued messages" placeholder in the
/// empty box once a line is queued, and "⏸ manual mode on · 1 shell · esc to interrupt · ↓ to manage" under it. Real private tmux;
/// never `-L talos`.
@Suite("Pointers into a busy turn are queued", .serialized, .enabled(if: Rig.hasTmux))
struct QueuedPointerTests {
  @Test func threePointersIntoOneBusyTurnAreAllTypedAndEntered() throws {
    let r = try WorkerRig(scenario: "worker-queued.sh")
    defer { r.teardown() }
    let audit = r.root + "/audit.log"
    r.mgr.tune { $0.auditLogPath = audit }
    r.mgr.startTicking()
    let ids = ["m_01JBF3V7Q8K2M4N6P8R0S2T401", "m_01JBF3V7Q8K2M4N6P8R0S2T402", "m_01JBF3V7Q8K2M4N6P8R0S2T403"]
    for (n, m) in ids.enumerated() {
      try r.wake("trip", ids: [m])
      #expect(r.wait(20) { r.typedLines.count == n + 1 }, "pointer \(n + 1): \(r.typedLines) \(r.why("trip"))\n\(r.screen())")
    }
    usleep(1_500_000)
    #expect(r.typedLines == Array(repeating: "trip \(PointerTyper.text)", count: 3), "\(r.typedLines)")
    #expect(r.owed().until == nil, "\(r.owed())")
    let refused = r.lines(audit).filter { $0.contains("key_refused") || $0.contains(EnterDetection.auditEvent) }
    #expect(refused.isEmpty, "\(refused)")
    #expect(r.mgr.needsYou()["trip"] == nil, "\(r.mgr.needsYou())")
  }

}
