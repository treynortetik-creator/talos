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

  // MARK: S2: advance publishes a pane's state only after it has looked at the screen

  // MARK: S3: what a tick read is for that tick only

  // MARK: S4: a session that is not there is not "nobody is typing"

  // MARK: F4: both reads refused says nothing

  // MARK: F5: no cached screen on the slow path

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

}
