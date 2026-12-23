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
  func jumpWall(_ s: Double) { l.withLock { wall += s } }
  func jumpAwake(_ s: Double) { l.withLock { up += s } }
}

@Suite("Option C unknowns: pointer", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownPointer {
  @Test func aFailedClientListNeverTypes() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    try r.fault("list-clients", "hold")
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    usleep(800_000)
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

  /// The pointer goes in once, not twice, however long the Enter takes.
  @Test func aRetriedEnterDoesNotRepeatTheText() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    try r.fault("Enter", "hold")
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    usleep(700_000)
    r.clearFault("Enter")
    #expect(r.wait(5) { r.typedLines.count == 1 })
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

@Suite("Option C unknowns: is it gone", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownGone {

  /// The wake's pointer is typed and its Enter sent before anything here kills a worker. A message still owed when a worker dies is
  /// the next run's (`aCrashWithAPointerWaitingResumes`), so the manager starts it again at once and it is never seen parked: on a
  /// loaded machine the pointer is slower than the kill, and these tests waited for a state that was never reached.
  private func pointerSent(_ r: WorkerRig, sourceLocation: SourceLocation = #_sourceLocation) {
    #expect(r.wait(10, { r.allEvents.contains(.pointer(thread: "trip")) }), "the pointer was never sent: \(r.why("trip"))", sourceLocation: sourceLocation)
  }

  /// tmux unreachable and the group empty: the kernel settles it, or a dead worker would read as live for ever.
  @Test func aDeadGroupIsGoneEvenWhenTmuxCantSay() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    pointerSent(r)
    let pid = try #require(r.entry("trip")?.pane_pid)
    try r.fault("has-session", "hold")
    try r.fault("display-message", "hold")
    kill(pid, SIGKILL)
    #expect(r.wait(5) { r.state("trip") == "parked" }, "\(String(describing: r.state("trip")))")
  }

  /// `Process.run` throwing: status 127, every worker at once (a full process table, a moved binary).
  @Test func tmuxItselfMissingStopsNothing() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let pid = try #require(r.entry("trip")?.pane_pid)
    try FileManager.default.moveItem(atPath: shim, toPath: shim + ".away")
    usleep(1_000_000)
    try FileManager.default.moveItem(atPath: shim + ".away", toPath: shim)
    #expect(ProcessInspect.groupAlive(pid))
    #expect(r.up("trip"), "\(String(describing: r.state("trip")))")
    #expect(r.entry("trip")?.restarts.isEmpty == true)
  }

  /// No screen, no decision: not the idle park, and not the ready timeout.
  @Test func aFailedScreenReadStopsNothing() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(idle: 0.5, tmux: shim)
    r.mgr.startTicking()
    try r.fault("capture-pane", "hold")
    try r.wake("trip")
    // The start takes longer under load: wait for its pane, then give the idle park its window, and whole ticks after it.
    #expect(r.wait(8) { (r.entry("trip")?.pane_pid ?? 0) > 1 }, "the worker never started: \(r.why("trip"))")
    let pid = try #require(r.entry("trip")?.pane_pid)
    usleep(1_500_000)
    for _ in 0..<2 { r.mgr.tickOnce() }
    #expect(r.state("trip") == "starting")
    r.clearFault("capture-pane")
    #expect(r.wait(5) { r.state("trip") == "parked" }, "control: idle parks once the screen can be read")
    #expect(!ProcessInspect.groupAlive(pid))
  }

}

@Suite("Option C unknowns: off mid-work", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownOff {

  /// A running worker and a config that says nothing readable: it stays, whatever it says.
  @Test(arguments: [#"{"dedicated":"yes"}"#, #"{"dedicated":{"enabled":"yes"}}"#, "{ half a file"])
  func anUnreadableConfigLeavesARunningWorker(_ text: String) throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.manager()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let pid = try #require(r.entry("trip")?.pane_pid)
    try text.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    usleep(800_000)
    #expect(ProcessInspect.groupAlive(pid))
    #expect(r.up("trip"), "\(String(describing: r.state("trip")))")
  }

  /// With no config read since launch there are no settings: no wake is taken and no start can happen.
  @Test func noConfigAtLaunchTakesNoWake() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    try "{ half a file".write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    r.manager()
    try r.wake("trip")
    r.mgr.tickOnce()
    #expect(r.starts.isEmpty)
    #expect(FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/wake"), "the wake was thrown away")
    try r.writeConfig(maxLive: 3, threads: [("trip", nil)])
    r.mgr.startTicking()
    #expect(r.wait(8) { r.up("trip") }, "control: it runs once the config can be read")
  }
}

@Suite("Option C unknowns: adopt and start", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownAdopt {
  /// A wake for a worker adopt can't read waits in its file: taken now, it would start a second run or get lost.
  @Test func aWakeWaitsForAdoptToFinish() throws {
    // The box is drawn 0.6 s after the worker is live, as it can be on a loaded machine. The first pointer is typed before the app
    // goes: an owed pointer would survive the app (PointerOwedTests), but this test is about the wake that waits for adopt, and counts
    // exactly two lines.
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

  /// Quit with a worker still unread: signal nothing we can't prove is ours; the file keeps it for the next launch.
  @Test func quitLeavesAWorkerItCouldNotRead() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    let pid = try r.liveWorkerThenAppGone(tmux: shim)
    r.manager(tmux: shim)
    try r.fault("has-session", "hold")
    r.mgr.tickOnce()
    r.mgr.stopAll()
    #expect(ProcessInspect.groupAlive(pid))
    #expect(r.fileOnDisk?.threads["trip"]?.pane_pid == pid)
    #expect(r.fileOnDisk?.threads["trip"]?.state != "parked")
  }

  /// Restart tapped before the pane could be read: the tap runs, once, and isn't left armed.
  @Test func aControlBeforeThePaneWasReadStillRuns() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    r.firstTick()
    try r.fault("display-message", "hold")
    try r.wake("trip")
    r.mgr.tickOnce()
    #expect(r.wait(3) { r.starts.count == 1 })
    try r.wakeFile("trip", action: "restart", reason: "control")
    r.mgr.tickOnce()
    r.clearFault("display-message")
    r.mgr.startTicking()
    #expect(r.wait(10) { r.starts.count == 2 }, "\(String(describing: r.state("trip")))")
    #expect(r.wait(8) { r.up("trip") })
    usleep(500_000)
    try r.wakeFile("trip", action: "park", reason: "control")
    #expect(r.wait(8) { r.state("trip") == "parked" })
    usleep(500_000)
    #expect(r.starts.count == 2, "the tap stayed armed")
  }

}

@Suite("Option C unknowns: clock jumps", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownClock {

  /// docs/OPTION-C.md: a worker is not idle-parked while its pointer is owed. The input box is not on the pane yet, so the pointer
  /// stays owed for longer than the idle limit and nothing else keeps the worker from parking; once the box is drawn the line goes
  /// in, and then the idle park applies.
  @Test func aWorkerWithAPointerStillOwedIsNeverIdleParked() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let gate = r.root + "/gate"
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    r.env["FAKE_RV_BOX_FILE"] = gate
    r.manager(idle: 1)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let until = Date().addingTimeInterval(3)  // three times the idle limit
    while Date() < until {
      #expect(r.up("trip"), "\(String(describing: r.state("trip"))) \(r.why("trip"))")
      usleep(100_000)
    }
    FileManager.default.createFile(atPath: gate, contents: nil)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the line never went in: \(r.typedLines) \(r.why("trip"))")
    usleep(500_000)
    #expect(r.typedLines.count == 1, "\(r.typedLines)")
    #expect(r.wait(8) { r.state("trip") == "parked" }, "control: idle parking applies once nothing is owed")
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
    usleep(800_000)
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

  @Test func switchingOffCountsAsATapAndRescuesAGovernorStop() throws {
    let r = try noisy()
    defer { r.teardown() }
    let c = Clocks()
    _ = try hungTurn(r, c)
    try r.wakeFile("trip", action: "park", reason: "governor")
    #expect(r.wait(3) { r.state("trip") == "stopping" })
    try r.writeConfig(maxLive: 3, threads: [])
    r.mgr.tickOnce()  // reads the new config in this tick, which arms the limit
    #expect(r.state("trip") == "stopping")
    c.jumpAwake(890)
    r.mgr.tickOnce()  // a tick that sees 890 s: the limit runs from the switch-off
    #expect(r.state("trip") == "stopping", "ended before the limit")
    c.jumpAwake(11)
    #expect(r.wait(10) { r.mgr.tickOnce(); return !signals(r).isEmpty }, "switch-off never armed the limit")
  }

  /// An unknown stays a no-op: no screen, no signal, at or past the limit.
  @Test func aFailedReadNeverEndsATurn() throws {
    let r = try noisy()
    defer { r.teardown() }
    let shim = try r.faultShim()
    let c = Clocks()
    _ = try hungTurn(r, c, tmux: shim)
    try r.wakeFile("trip", action: "park", reason: "control")
    #expect(r.wait(3) { r.state("trip") == "stopping" })
    // `tickOnce()` is a barrier: it queues behind the tick that may be in flight and then runs one more, so every tick
    // that follows a fault change started after it. Without it, a tick whose `display-message` ran before the new fault
    // and whose `capture-pane` ran after the old one was lifted read BOTH, saw the jumped clock, and SIGTERMed (correctly).
    try r.fault("capture-pane", "hold")
    r.mgr.tickOnce()
    c.jumpAwake(1000)
    for _ in 0..<3 { r.mgr.tickOnce() }
    #expect(r.state("trip") == "stopping", "still stopping, so the empty signal log means unread, not unsent")
    #expect(signals(r).isEmpty, "signalled on an unread screen")
    try r.fault("display-message", "hold")  // the screen stays unreadable until the pane is unreadable too
    r.mgr.tickOnce()
    r.clearFault("capture-pane")
    for _ in 0..<3 { r.mgr.tickOnce() }
    #expect(r.state("trip") == "stopping", "still stopping, so the empty signal log means unread, not unsent")
    #expect(signals(r).isEmpty, "signalled on an unread pane")
    r.clearFault("display-message")
    #expect(r.wait(3) { !signals(r).isEmpty }, "control: it ends once it can be read")
  }

}

@Suite("Option C unknowns: two copies", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUnknownCopies {
  /// Quit on the running copy: it keeps the lock until the process ends, so a passive copy can't start what it just stopped.
  @Test func aPassiveCopyStartsNothingDuringQuit() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.manager()
    let a = r.mgr!
    a.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let b = r.manager(install: false)
    defer { b.detach() }
    b.startTicking()
    usleep(300_000)
    a.stopAll()
    try r.wake("trip")
    usleep(700_000)
    #expect(!b.isActive)
    #expect(r.starts.count == 1, "\(r.starts.count) starts")
  }

}
