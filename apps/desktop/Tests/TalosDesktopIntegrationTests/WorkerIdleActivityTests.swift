import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Idle parking follows what the session does, not what the pane repaints (docs/OPTION-C.md, "Idle"). A thread session's status line
/// ("Talos: Sonnet 5 | 7d: 20%": the one Talos sets, WorkerUsage, under the input box) repaints when usage changes, so tmux's `window_activity` moves
/// with no turn at all. The fake worker (`review-worker.sh`) repaints such a row on `FAKE_RV_STATUS`. Private tmux (`talos-test-…`,
/// never `-L talos`) and the fake claude only.
private let scenario = "review-worker.sh"

extension WorkerRig {

  /// One thread's entry in `workers.json`, as plain JSON: the keys are what the file holds, not what a type calls them.
  func rawEntry(_ id: String = "trip") -> [String: Any]? {
    guard let d = FileManager.default.contents(atPath: talosHome + "/workers.json"),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    else { return nil }
    return (root["threads"] as? [String: Any])?[id] as? [String: Any]
  }

  /// The idle limit a test is about, set only once the thing it tests is on the pane. A limit of a few seconds that runs while the
  /// test is still setting up parks the worker first on a busy machine, so a worker is started with `noIdleLimit`.
  func startIdleLimit(_ seconds: Double) { mgr.tune { $0.idleSecondsOverride = seconds } }

  static let noIdleLimit: Double = 600

  /// Stays up for `seconds`, checked every 100 ms. The message names the state if it does not.
  func staysUp(for seconds: Double, _ why: String) -> Bool { staysUp(until: Date().addingTimeInterval(seconds), why) }

  /// Stays up until `deadline`, checked every 100 ms. Only a look that came back before the deadline counts: on a busy machine one
  /// read of the state can take a second or more (it waits for a tick to end), and a park it sees after the window is not a park
  /// inside it. At least one look must come back in time, or nothing was checked.
  func staysUp(until deadline: Date, _ why: String) -> Bool {
    var looks = 0
    while Date() < deadline {
      let isUp = up("trip")
      guard Date() < deadline else { break }
      looks += 1
      if !isUp {
        Issue.record("\(why): \(String(describing: state("trip"))) \(self.why("trip"))")
        return false
      }
      usleep(100_000)
    }
    if looks == 0 { Issue.record("\(why): no look at the state came back inside the window") }
    return looks > 0
  }
}

@Suite("Idle parking follows real activity", .enabled(if: Rig.hasTmux))
struct WorkerIdleActivity {

  /// Control: a busy worker is never parked, whatever the screen shows. The noise is the same line over and over (tmux sees output; the
  /// text does not change), and the idle limit is a fraction of the run.
  @Test func aBusyWorkerIsNeverParkedEvenWhenTheScreenTextStaysTheSame() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "trip"])
    defer { r.teardown() }
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    r.manager(idle: WorkerRig.noIdleLimit, busyWindow: 2.5)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.state("trip") == "busy" }, "\(r.why("trip"))")
    r.startIdleLimit(1)
    #expect(r.staysUp(for: 2.5, "parked while output was coming"))
    FileManager.default.createFile(atPath: r.root + "/quiet", contents: nil)
    #expect(r.wait(10) { r.state("trip") == "parked" }, "control: quiet, it parks: \(r.why("trip"))")
  }

  /// Control: a pointer still owed is never idle-parked, status line or not; once it is typed the idle limit applies.
  @Test func aPointerStillOwedBlocksTheParkEvenWithAStatusLineRepainting() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1", "FAKE_RV_ECHO_BOX": "1"])
    defer { r.teardown() }
    let gate = r.root + "/gate"
    r.env["FAKE_RV_BOX_FILE"] = gate
    r.manager(idle: 2)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.staysUp(for: 4.5, "parked with the pointer owed"), "twice the idle limit, no input box on the pane")
    FileManager.default.createFile(atPath: gate, contents: nil)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the line never went in: \(r.typedLines) \(r.why("trip"))")
    #expect(r.wait(10) { r.state("trip") == "parked" }, "control: nothing owed, only the status row moving, it parks: \(r.why("trip"))")
  }

  /// The client list can't be read: that is not "nobody is typing". No park until it can.
  @Test func anUnreadableClientListHoldsTheIdlePark() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(idle: WorkerRig.noIdleLimit, tmux: shim)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    try r.fault("list-clients", "hold")
    r.ticksPass(1)
    r.startIdleLimit(2)
    #expect(r.staysUp(for: 3.5, "parked with the client list unreadable"), "well past the idle limit")
    r.clearFault("list-clients")
    #expect(r.wait(10) { r.state("trip") == "parked" }, "control: readable again, it parks: \(r.why("trip"))")
  }
}
