import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #2115: what the worker manager parks and stops to free memory. Real private tmux and the fake claude for the park; the processes of the
/// second test are made up and nothing is signalled.
@Suite("Free memory: thread sessions", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerMemoryFreeTests {

  @Test func onlyAnEndedSessionsRecordedBuildIsSignalled() throws {
    let r = try WorkerRig(threads: ["trip"])
    defer { r.teardown() }
    r.makeManager()
    r.mgr.tickOnce()  // takes the lock
    let record = GroupSnapshot(
      nonce: "n", pane_pid: 90,
      groups: [.init(pgid: 100, sid: 90, leader_start_us: 500, members: [.init(pid: 100, start_us: 500), .init(pid: 101, start_us: 500)])])
    try FileManager.default.createDirectory(atPath: r.talosHome + "/workers/trip", withIntermediateDirectories: true)
    try CutTurnGroups.save(record, to: r.mgr.groupsPath("trip"))
    // 100: recorded. 101: its pid used again since. 555: never recorded, same command and folder. 556: nor this one, though in that group.
    let rows = [
      ProcRow(pid: 100, ppid: 1, pgid: 100, sid: 90, startUs: 500), ProcRow(pid: 101, ppid: 1, pgid: 100, sid: 90, startUs: 900),
      ProcRow(pid: 555, ppid: 1, pgid: 555, sid: 555, startUs: 500), ProcRow(pid: 556, ppid: 1, pgid: 100, sid: 90, startUs: 500),
    ]
    let folder = r.agentDir
    var sent: [Int32] = []
    let stop = { (startOf: @escaping (Int32) -> Int64?) in
      sent = []
      _ = r.mgr.stopStrayBuilds(
        checkout: r.root + "/co", table: { rows }, look: { _ in .init(argv: ["bun", "test"], cwd: folder) }, startOf: startOf,
        signal: { sent.append($0) })
    }
    let asListed = { (pid: Int32) in rows.first { $0.pid == pid }?.startUs }
    stop(asListed)
    #expect(sent == [100])
    stop { _ in 1 }
    #expect(sent == [], "the pid changed hands between the list and the signal")
    r.mgr.queue.sync {
      var live = r.mgr.rt["trip"] ?? WorkerManager.Runtime(entry: .init(threadId: "trip", cwd: folder))
      live.entry.state = "live"
      r.mgr.rt["trip"] = live
    }
    stop(asListed)
    #expect(sent == [], "a session that still runs keeps its processes")
  }
}
