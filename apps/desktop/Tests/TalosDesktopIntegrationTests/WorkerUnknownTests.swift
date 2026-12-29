import Foundation
import Testing
import TalosTestSupport
import TalosDesktopCore
import TalosSupervisor

/// "Uncertain state must never cause an action": every read that can fail, failing, through the real manager. Private tmux
/// (`talos-test-…`) and the fake claude only. `tick` is a real tick on a real clock unless a test injects one.
private let scenario = "review-worker.sh"

private final class Clocks: @unchecked Sendable {
  private let l = NSLock()
  private var wall = Date().timeIntervalSince1970
  private var up: Double = 0
  private let born = Date()
  /// Follows real time, plus whatever a test added.
  var now: Double { l.withLock { wall + Date().timeIntervalSince(born) } }
  var awake: Double { l.withLock { up + Date().timeIntervalSince(born) } }
  func jumpAwake(_ s: Double) { l.withLock { up += s } }
}

@Suite("Option C unknowns: pointer", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownPointer {
  @Test func aWakeWaitsForAdoptToFinish() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_BOX_DELAY": "0.6"])
    defer { r.teardown() }
    let shim = try r.faultShim()
    let pid = try r.liveWorkerThenAppGone(tmux: shim, pointerTyped: true)
    r.manager(tmux: shim)
    try r.fault("has-session", "hold")
    try r.wake("trip")
    r.mgr.tickOnce()
    r.mgr.tickOnce()
    #expect(r.up("trip"), "\(String(describing: r.state("trip")))")
    #expect(!r.mgr.ownedGroups.contains(pid))
    #expect(FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/wake"))
    r.clearFault("has-session")
    r.mgr.tickOnce()
    #expect(r.mgr.ownedGroups.contains(pid))
    r.mgr.tickOnce()
    #expect(r.wait(5) { r.mgr.tickOnce(); return r.typedLines.count == 2 }, "\(r.typedLines)")
    #expect(r.starts.count == 1, "no second run")
  }

  @Test func aFailedClientListNeverTypes() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    try r.fault("list-clients", "hold")
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    r.ticksPass()
    #expect(r.typedLines.isEmpty, "typed with the typing guard unread")
    r.clearFault("list-clients")
    #expect(r.wait(5) { r.typedLines.count == 1 }, "control: it goes in once the guard can be read")
  }


  /// What the pane shows right now: the same screen the manager reads, from the real tmux.
  private func paneText(_ r: WorkerRig) -> String {
    r.tmuxCmd(["capture-pane", "-p", "-J", "-t", "=t-trip:"]).out
  }

  /// The text is in, the Enter failed, and a dialog comes up: the owed Enter must not answer it.
  @Test func anOwedEnterWaitsForTheScreenToo() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let flag = r.root + "/dialog"
    r.env["FAKE_RV_DIALOG"] = flag
    r.env["FAKE_RV_DIALOG_GONE"] = r.root + "/gone"
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    try r.fault("Enter", "hold")
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    // the text is typed (the pane echoes it) and the Enter is owed; a whole tick after that has retried the Enter and been refused
    #expect(r.wait(8) { paneText(r).contains(PointerTyper.text) }, "the pointer text was never typed")
    r.mgr.tickOnce()
    #expect(r.typedLines.isEmpty, "Enter went in while the fault was held")
    FileManager.default.createFile(atPath: flag, contents: nil)
    #expect(r.wait(8) { paneText(r).contains("Yes, I trust this folder") }, "the dialog never came up")
    r.mgr.tickOnce()  // barrier: this tick, and every later one, reads the dialog on screen
    r.clearFault("Enter")
    for _ in 0..<3 { r.mgr.tickOnce() }  // whole ticks with the Enter working and the dialog up
    #expect(r.typedLines.isEmpty, "Enter went into a dialog")
    // control: the owed Enter does go in once the dialog is gone and the input box is back (the typed text stays in the tty; a pane
    // with no box would hold it, as it holds the pointer)
    FileManager.default.createFile(atPath: r.root + "/gone", contents: nil)
    #expect(r.wait(8) { !paneText(r).contains("Yes, I trust this folder") }, "the dialog stayed on screen")
    #expect(r.wait(8) { r.mgr.tickOnce(); return r.typedLines.count == 1 }, "control: it goes in once the dialog is gone: \(r.typedLines)")
    #expect(r.typedLines.first == "trip \(PointerTyper.text)", "\(r.typedLines)")
  }

  /// A message still waiting when a worker crashes isn't lost: the next run takes it, and is told to.
  @Test func aCrashWithAPointerWaitingResumes() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.typedLines.count == 1 })
    let pid = try #require(r.entry("trip")?.pane_pid)
    try r.fault("capture-pane", "hold")
    r.mgr.tickOnce()  // barrier: any tick already in flight has finished, so the wake below is read under the fault
    try r.wake("trip")
    for _ in 0..<3 { r.mgr.tickOnce() }
    try r.fault("list-clients", "hold")
    r.mgr.tickOnce()  // barrier: from here every tick sees list-clients held, so the pointer cannot be typed before the crash
    r.clearFault("capture-pane")  // cleared only after list-clients is held: no tick sees neither fault and types the pointer early
    kill(pid, SIGKILL)
    #expect(r.wait(6) { r.starts.count == 2 }, "\(String(describing: r.state("trip")))")
    r.clearFault("list-clients")
    #expect(r.wait(6) { r.typedLines.count == 2 })
  }
}

@Suite("Option C unknowns: off mid-work", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownOff {

  /// A running worker and a config that says nothing readable: it stays, whatever it says.
  @Test(arguments: [#"{"dedicated":"yes"}"#, "{ half a file"])
  func anUnreadableConfigLeavesARunningWorker(_ text: String) throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.manager()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let pid = try #require(r.entry("trip")?.pane_pid)
    try text.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    r.ticksPass()
    #expect(ProcessInspect.groupAlive(pid))
    #expect(r.up("trip"), "\(String(describing: r.state("trip")))")
  }
}

/// R11: a hung turn that keeps printing would otherwise hold `stopping` for ever. A tap gives up on it after `stopLimit`, on
/// the awake clock, SIGTERM then SIGKILL, then the queued action. The governor never does.
@Suite("Option C stop limit", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerStopLimit {
  private func hungTurn(
    _ r: WorkerRig, _ c: Clocks, parkGrace: Double = 2, tmux: String? = nil, before: ((WorkerManager) -> Void)? = nil
  ) throws -> String {
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    let m = r.manager(tmux: tmux, parkGrace: parkGrace, busyWindow: 2.5, now: { c.now }, awake: { c.awake })
    before?(m)  // before the first tick: `onEvent` is read on the manager's queue
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.state("trip") == "busy" })
    return try #require(r.entry("trip")?.session_id)
  }

  private func noisy() throws -> WorkerRig {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "trip"])
    r.env["FAKE_RV_SIGLOG"] = r.root + "/signals"
    return r
  }

  private func signals(_ r: WorkerRig) -> [String] { r.lines(r.root + "/signals") }

  @Test(arguments: ["park", "restart", "fresh"])
  func anOwnerTapEndsAHungTurnAtTheLimit(action: String) throws {
    let r = try noisy()
    defer { r.teardown() }
    let c = Clocks()
    let sid = try hungTurn(r, c)
    try r.wakeFile("trip", action: action, reason: "control")
    #expect(tapTaken(r, "trip"), "the tap was never taken")
    c.jumpAwake(890)
    r.mgr.tickOnce()  // a tick that sees 890 s
    #expect(r.state("trip") == "stopping", "ended before the limit")  // the real check: a SIGTERM would have moved it to parking
    #expect(signals(r).isEmpty, "signalled before the limit")  // the fake logs asynchronously, so this one alone could miss it
    c.jumpAwake(20)
    #expect(r.wait(10) { r.mgr.tickOnce(); return !signals(r).isEmpty }, "no SIGTERM at the limit")
    switch action {
    case "park":
      #expect(r.wait(5) { r.state("trip") == "parked" })
      #expect(r.entry("trip")?.session_id == sid, "the conversation is kept")
      #expect(r.starts.count == 1)
    case "restart":
      #expect(r.wait(8) { r.starts.count == 2 })
      #expect(r.starts.last?.contains("--resume \(sid)") == true)
    default:
      #expect(r.wait(8) { r.starts.count == 2 })
      r.mgr.tickOnce()  // barrier: queue.sync, returns after the tick that started it has published
      let e = r.entry("trip")
      #expect(e?.previous_ids == [sid], "\(String(describing: e)) argv \(r.starts.last ?? "-") events \(r.allEvents)")
      #expect(r.starts.last?.contains("--session-id") == true && r.starts.last?.contains("--resume") == false, "\(r.starts.last ?? "-")")
      #expect(e?.session_id != sid)
    }
  }

  @Test func theGovernorNeverEndsATurn() throws {
    let r = try noisy()
    defer { r.teardown() }
    let c = Clocks()
    _ = try hungTurn(r, c)
    try r.wakeFile("trip", action: "park", reason: "governor")
    #expect(r.wait(3) { r.state("trip") == "stopping" })
    c.jumpAwake(100_000)
    r.ticksPass()
    #expect(signals(r).isEmpty, "the governor stopped a turn")
    #expect(r.state("trip") == "stopping")
  }

  /// Waits until the manager has taken the wake file. It renames the file and acts on it inside one tick, so the file can be gone
  /// while that tick is still running. The check comes first and `tickOnce` after it: it queues behind a tick already running, so
  /// when the file was gone the tap has armed its limit by the time this returns and the clock can move.
  private func tapTaken(_ r: WorkerRig, _ id: String) -> Bool {
    r.wait(10) {
      let gone = !FileManager.default.fileExists(atPath: r.talosHome + "/workers/" + id + "/wake")
      r.mgr.tickOnce()
      return gone
    }
  }
}

@Suite("Option C unknowns: two copies", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownCopies {
  /// A passive copy writes nothing when quit; Quit on the running copy keeps the lock until the process ends, so another
  /// copy can't start what it just stopped.
  @Test func aPassiveCopyWritesNothingAndStartsNothingDuringQuit() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.manager()
    let a = r.mgr!
    try r.wake("trip")
    #expect(r.wait(8) { a.tickOnce(); return r.up("trip") })
    #expect(r.wait(8) { a.tickOnce(); return (r.fileOnDisk?.threads["trip"]?.pane_pid ?? 0) > 1 })
    let before = try #require(r.fileOnDisk)
    let quitting = r.manager(install: false)
    defer { quitting.detach() }
    quitting.tickOnce()
    #expect(!quitting.isActive, "the rig holds the lock")
    quitting.stopAll()
    #expect(r.fileOnDisk == before, "a passive copy wrote workers.json")
    let b = r.manager(install: false)
    defer { b.detach() }
    a.stopAll()
    try r.wake("trip")
    for _ in 0..<3 { b.tickOnce() }
    #expect(!b.isActive)
    #expect(r.starts.count == 1, "\(r.starts.count) starts")
  }
}
