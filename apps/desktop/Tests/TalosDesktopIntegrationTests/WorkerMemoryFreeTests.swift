import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #2115: what the worker manager parks and stops to free memory. Real private tmux and the fake claude for the park; the processes of the
/// second test are made up and nothing is signalled.
@Suite("Free memory: thread sessions", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerMemoryFreeTests {
  @Test func onlyASessionWithNoTurnIsParked() throws {
    let r = try WorkerRig(threads: ["trip"])
    defer { r.teardown() }
    r.makeManager()
    try r.wake("trip")
    #expect(r.wait(20) { r.mgr.tickOnce(); return r.state("trip") == "live" && r.mgr.autoUpdateLook().notQuiet.isEmpty }, "\(r.why("trip"))")
    // each hold is set on the session and taken off again: none of them may be parked
    let holds: [(String, (inout WorkerManager.Runtime) -> Void, (inout WorkerManager.Runtime) -> Void)] = [
      ("busy", { $0.entry.state = "busy" }, { $0.entry.state = "live" }),
      ("starting", { $0.entry.state = "starting" }, { $0.entry.state = "live" }),
      ("a turn", { $0.entry.turn_started_at = ISOTime.string(Date().timeIntervalSince1970) }, { $0.entry.turn_started_at = nil }),
      ("an owner question", { $0.needsYouPrompt = "Allow?" }, { $0.needsYouPrompt = nil }),
      ("an owed message", { $0.pendingPointer = true }, { $0.pendingPointer = false }),
    ]
    for (name, set, clear) in holds {
      r.mgr.queue.sync { set(&r.mgr.rt["trip"]!) }
      #expect(r.mgr.parkIdleForMemory() == 0, "\(name)")
      r.mgr.queue.sync { clear(&r.mgr.rt["trip"]!) }
    }
    r.mgr.procTable = { nil }  // a process list that cannot be read: work under it is unknown
    #expect(r.mgr.parkIdleForMemory() == 0)
    r.mgr.procTable = { [] }
    #expect(r.mgr.parkIdleForMemory(except: ["trip"]) == 0, "a card waits for the owner's answer")
    #expect(r.mgr.parkIdleForMemory() == 1, "\(r.why("trip"))")
    #expect(r.wait(10) { r.mgr.tickOnce(); return r.state("trip") == "parked" }, "\(r.why("trip"))")
  }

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
