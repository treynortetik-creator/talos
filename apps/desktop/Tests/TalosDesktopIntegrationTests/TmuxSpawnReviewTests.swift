import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// What the review of the tmux-spawn change found: reads that outlive the moment they were made in, and reads that are answered from a
/// table when they should not be. Private tmux (`talos-test-...`) only.
@Suite("Mac app: tmux reads kept too long", .serialized, .enabled(if: Rig.hasTmux))
struct TmuxSpawnReviewTests {
  static func ok(_ out: String) -> RunResult { RunResult(status: 0, stdout: Data(out.utf8), stderr: Data(), timedOut: false) }

  func rig(_ count: Int = 3) throws -> (r: WorkerRig, clock: SkewClock, log: String) {
    let (r, clock, log) = try TmuxSpawnCountTests().idleRig(count)
    return (r, clock, log)
  }

  func launches(_ r: WorkerRig, _ log: String, from: Int, _ sub: String) -> Int {
    r.subcommands(log, from: from).filter { $0 == sub }.count
  }

  // MARK: M1: a write ends, and what was read while it ran is not kept

  /// The worker's `list-panes` began after the write was announced and tmux answered it before the write ran: the table it made is Main's
  /// table from before the respawn. It is dropped again when the write has finished.
  @Test func aReadAnsweredWhileAWorkerSendRanIsNotKeptAfterIt() throws {
    let rg = try WorkerRig(threads: ["alpha"], maxLive: 3)
    defer { rg.teardown() }
    rg.makeManager(awake: { Date().timeIntervalSince1970 })
    let table = TmuxPaneTable.shared(socket: rg.socket)
    let write = ["/bin/sh", "-c", "sleep 1", "x", "y", "respawn-pane"]
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      _ = rg.mgr.run(write)
      done.signal()
    }
    usleep(400_000)  // the send is running
    _ = table.read(maxAge: 0) { Self.ok("agent|%1|4242|0|||1700000000|1700000000|0|1|1\n") }
    done.wait()
    #expect(table.peek(maxAge: 5) == nil, "a table read while the send ran was kept after it")
  }

  // MARK: S1: a victim is chosen on reads made just before

  @Test func aCapVictimIsChosenOnAFreshReadOfPanesAndClients() throws {
    let (r, clock, log) = try rig(6)
    defer { r.teardown() }
    try r.writeConfig(maxLive: 5, threads: TmuxSpawnCountTests.ids.map { ($0, nil) })
    func parked() -> Bool { TmuxSpawnCountTests.ids.contains { ["parking", "parked", "stopping"].contains(r.state($0) ?? "") } }
    var names: [String] = []
    for _ in 0..<12 where !parked() {  // the lowered cap is read a few ticks later
      clock.jump(1)
      let before = r.logLength(log)
      r.mgr.tickOnce()
      names = r.subcommands(log, from: before)
    }
    #expect(parked(), "no victim was chosen: \(names)")  // the first tick that began to stop one
    // `names` is the tick that chose it: what it read before its first write is what the choice rests on
    let reads = Array(names.prefix { ["list-panes", "list-clients", "capture-pane", "display-message", "has-session"].contains($0) })
    #expect(reads.filter { $0 == "list-panes" }.count >= 2, "the panes were not read again before a victim was chosen: \(names)")
    #expect(reads.filter { $0 == "list-clients" }.count >= 2, "the clients were not read again before a victim was chosen: \(names)")
  }

  // MARK: S2: advance publishes a pane's state only after it has looked at the screen

  @Test func readingAPaneDoesNotPublishItsStateForBusy() throws {
    let (r, _, _) = try rig(1)
    defer { r.teardown() }
    guard let group = r.entry("alpha")?.pane_pid else {
      Issue.record("no pid")
      return
    }
    r.mgr.tickReads.clear()
    _ = r.mgr.pane("alpha", group: group)
    #expect(r.mgr.tickReads.states["alpha"] == nil, "the state was published before the screen was looked at")
  }

  // MARK: S3: what a tick read is for that tick only

  @Test func readsOutsideATickAreNotKept() throws {
    let (r, _, log) = try rig(2)
    defer { r.teardown() }
    r.mgr.tickReads.clear()
    var from = r.logLength(log)
    _ = r.mgr.paneTableRead()
    _ = r.mgr.paneTableRead()
    #expect(launches(r, log, from: from, "list-panes") == 2, "a second look outside a tick answered from the first")
    from = r.logLength(log)
    _ = r.mgr.clientActivities("alpha")
    _ = r.mgr.clientActivities("alpha")
    #expect(launches(r, log, from: from, "list-clients") == 2, "a second look at the clients outside a tick answered from the first")
  }

  // MARK: S4: a session that is not there is not "nobody is typing"

  @Test func aSessionThatIsNotThereHasNoReadableClients() throws {
    let (r, _, _) = try rig(1)
    defer { r.teardown() }
    r.mgr.tickReads.clear()
    #expect(r.mgr.clientActivities("ghost") == nil)
    #expect(r.mgr.clientActivities("alpha") == [], "a session with nobody attached has no clients")
  }

  // MARK: F4: both reads refused says nothing

  @Test func whenListPanesAndHasSessionBothRefuseNothingIsGone() throws {
    let r = try WorkerRig(threads: ["alpha"], maxLive: 3)
    defer { r.teardown() }
    let clock = SkewClock()
    r.makeManager(awake: clock.read)
    r.mgr.tune {
      $0.tick = 3600
      $0.tmux = (try? r.faultShim()) ?? $0.tmux
    }
    r.mgr.startTicking()
    try r.wake("alpha", action: "resume", ids: [])
    #expect(r.wait(60) { r.mgr.tickOnce(); return r.state("alpha") == "live" })
    guard let group = r.entry("alpha")?.pane_pid else {
      Issue.record("no pid")
      return
    }
    try r.fault("display-message", "hold")  // list-panes
    try r.fault("has-session", "hold")
    r.mgr.tickReads.clear()
    if case .unknown = r.mgr.pane("alpha", group: group) {} else { Issue.record("pane() said something with both reads refused") }
    r.mgr.tickReads.clear()
    if case .unknown = r.mgr.claimPane("alpha") {} else { Issue.record("claimPane() said something with both reads refused") }
    r.mgr.tickReads.clear()
    if case .unknown = r.mgr.sessionName("alpha") {} else { Issue.record("sessionName() said something with both reads refused") }
  }

  // MARK: F5: no cached screen on the slow path

  @Test func aBusyReadWithNoStateReadsTheScreenLive() throws {
    let (r, _, log) = try rig(1)
    defer { r.teardown() }
    r.mgr.tickReads.clear()
    r.mgr.tickReads.screens["alpha"] = "a screen from long ago"
    if let held = r.mgr.rt["alpha"]?.seenActivity { r.mgr.rt["alpha"]?.seenActivity = held - 5 }  // the pane has printed since
    let from = r.logLength(log)
    _ = r.mgr.isBusy("alpha", now: Date().timeIntervalSince1970)
    #expect(launches(r, log, from: from, "capture-pane") == 1, "the screen was taken from the tick's cache")
  }

  // MARK: R1-1: the update restart asks the pane now, not as the tick saw it

  /// A worker was quiet when `advance` read it; a turn has begun since, with nothing sent to tmux (a message through the bridge). The
  /// restart for an update decides late in the tick: it must read the pane again, not take what the tick kept.
  @Test func anUpdateRestartReadsThePaneAfresh() throws {
    let (r, _, log) = try rig(1)
    defer { r.teardown() }
    r.mgr.tickReads.clear()
    guard case .state(let seen) = r.mgr.lookupPane("alpha") else {
      Issue.record("no pane state")
      return
    }
    r.mgr.tickReads.active = true
    r.mgr.tickReads.states["alpha"] = seen  // as `advance` kept it: the pane is quiet
    defer { r.mgr.tickReads.active = false }
    _ = r.tmuxCmd(["send-keys", "-t", "=t-alpha:", "-l", "x"])  // output, with no write through the manager
    usleep(1_200_000)
    let from = r.logLength(log)
    let quiet = r.mgr.updateQuiet("alpha")
    #expect(launches(r, log, from: from, "list-panes") >= 1, "the pane was not read again before the restart was decided")
    #expect(!quiet, "a session that has just printed was found quiet")
    #expect((r.mgr.rt["alpha"]?.seenActivity ?? 0) > (seen.activity ?? .infinity), "busy was judged on the kept output time, not the new one")
  }

  /// The idle park decides on the pane as it is now: a turn a message began after this tick's first read must not be cut by the park.
  @Test func anIdleParkReadsThePaneAfresh() throws {
    let (r, _, log) = try rig(1)
    defer { r.teardown() }
    r.mgr.tickReads.clear()
    guard case .state(let seen) = r.mgr.lookupPane("alpha") else {
      Issue.record("no pane state")
      return
    }
    r.mgr.tickReads.active = true
    r.mgr.tickReads.states["alpha"] = seen  // as `advance` kept it at the start of the tick: the pane was quiet
    defer { r.mgr.tickReads.active = false }
    _ = r.tmuxCmd(["send-keys", "-t", "=t-alpha:", "-l", "x"])  // a turn begins, with no write through the manager
    usleep(1_200_000)
    let from = r.logLength(log)
    let quiet = r.mgr.stillQuietForPark("alpha", now: r.mgr.now())
    #expect(launches(r, log, from: from, "list-panes") >= 1, "the pane was not read again before the park was decided")
    #expect(!quiet, "a session that has just printed would be parked")
  }

  // MARK: R1-2: a redraw in the second of the read is read, not served stale

  @Test func aScreenReadInTheSecondOfTheLastOutputIsReadAgain() throws {
    let (r, _, log) = try rig(1)
    defer { r.teardown() }
    r.mgr.tune { $0.screenRecheck = 600 }
    guard case .state(var ps) = r.mgr.lookupPane("alpha"), let activity = ps.activity, let text = r.mgr.rt["alpha"]?.screenText else {
      Issue.record("no pane state or kept screen")
      return
    }
    func look(readAt wall: Double) -> Int {
      r.mgr.rt["alpha"]?.shot = ScreenShot(activity: activity, wall: wall, awake: r.mgr.awake(), quiet: true)
      var p = ps
      let from = r.logLength(log)
      _ = r.mgr.screenForTick("alpha", ps: &p)
      return launches(r, log, from: from, "capture-pane")
    }
    // control: the read began after the second of the output had ended, so anything printed later has a later time: the kept screen stands
    #expect(look(readAt: activity + 1.5) == 0, "a screen read after the output's second was read again")
    // the read began INSIDE that second: a redraw later in it has the same time, so the kept screen cannot be trusted
    #expect(look(readAt: activity + 0.5) == 1, "a screen read in the second of the last output was served stale")
    _ = text
    ps.activity = activity
  }
}
