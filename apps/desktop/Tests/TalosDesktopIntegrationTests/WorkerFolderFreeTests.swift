import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A thread refused with `folder_claimed` is looked at again each tick against the folder it is set to NOW (the same holder and family
/// rules as a start), never against the folder its last session ran in. Held: nothing changes and nothing is said. Free: it is parked
/// again, error cleared, so the next message starts it. Real private tmux and the fake claude.
@Suite("Option C: a folder conflict clears when the folder is free", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerFolderFreeTests {
  /// "aa" runs in the busy folder; "trip" last ran in a free folder, has been moved to the busy one, and was refused there.
  static func movedIntoABusyFolder() throws -> (WorkerRig, busy: String, free: String) {
    let r = try WorkerRig(threads: ["aa", "trip"])
    let busy = r.root + "/home/busy"
    let free = r.root + "/home/free"
    for d in [busy, free] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    try r.writeConfig(maxLive: 3, threads: [("aa", busy), ("trip", free)])
    r.mgr.tune { $0.auditLogPath = r.lookAuditPath }
    try r.wake("aa")
    #expect(r.until { r.up("aa") }, "\(r.why("aa"))")
    try r.wake("trip")
    #expect(r.until { r.up("trip") }, "\(r.why("trip"))")
    try r.wake("trip", action: "park", ids: [])
    #expect(r.until { r.state("trip") == "parked" }, "\(r.why("trip"))")
    try r.writeConfig(maxLive: 3, threads: [("aa", busy), ("trip", busy)])
    try r.wake("trip")
    #expect(r.until { r.state("trip") == "failed" }, "\(r.why("trip"))")
    #expect(r.entry("trip")?.error?.code == "folder_claimed")
    return (r, busy, free)
  }

  /// A pointer that arrives while the thread is failed does the same check first: free, it starts the thread. The thread is moved to a
  /// free folder and the message comes in the same beat, so the pointer is the first thing to find it failed.
  @Test func aPointerForAFailedThreadWhoseFolderIsFreeStartsIt() throws {
    let (r, busy, free) = try Self.movedIntoABusyFolder()
    defer { r.teardown() }
    let before = r.starts.count
    try r.writeConfig(maxLive: 3, threads: [("aa", busy), ("trip", free)])
    try r.wake("trip")
    r.mgr.tickOnce()
    #expect(r.until { r.up("trip") }, "a pointer for a freed thread starts it: \(r.why("trip"))")
    #expect(r.starts.count == before + 1)
  }
}

extension WorkerRig {
  /// Ticks by hand until `cond` holds (a test that needs two things to happen in one beat drives the beats itself).
  fileprivate func until(_ cond: () -> Bool) -> Bool { wait(20) { mgr.tickOnce(); return cond() } }
}
