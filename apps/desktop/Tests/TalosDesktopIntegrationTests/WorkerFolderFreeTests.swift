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


  @Test func onceTheHolderHasLeftTheThreadIsParkedWithItsErrorClearedAndOneLine() throws {
    let (r, _, _) = try Self.movedIntoABusyFolder()
    defer { r.teardown() }
    let startsBefore = r.starts.count
    try r.wake("aa", action: "park", ids: [])
    #expect(r.until { r.state("aa") == "parked" }, "\(r.why("aa"))")
    #expect(r.until { r.state("trip") == "parked" }, "freed: \(r.why("trip"))")
    let e = try #require(r.entry("trip"))
    #expect(e.error == nil)
    #expect(e.parked_at != nil, "parked_at is set")
    #expect(r.audited.components(separatedBy: "worker_folder_free thread=trip").count == 2, "one line: \(r.audited)")
    for _ in 0..<6 { r.mgr.tickOnce(); usleep(100_000) }
    #expect(r.starts.count == startsBefore, "freeing starts nothing")
    #expect(r.fileOnDisk?.threads["trip"]?.state == "parked", "published")
    // the next message starts it, in the folder it is set to
    try r.wake("trip")
    #expect(r.until { r.up("trip") }, "\(r.why("trip"))")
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

  /// Held: the pointer is dropped, as before. It is not owed once the folder frees.
  @Test func aPointerForAFailedThreadWhoseFolderIsHeldIsDropped() throws {
    let (r, _, _) = try Self.movedIntoABusyFolder()
    defer { r.teardown() }
    let before = r.starts.count
    try r.wake("trip")
    for _ in 0..<10 { r.mgr.tickOnce(); usleep(100_000) }
    #expect(r.state("trip") == "failed")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/wake"), "taken")
    try r.wake("aa", action: "park", ids: [])
    #expect(r.until { r.state("trip") == "parked" }, "\(r.why("trip"))")
    for _ in 0..<8 { r.mgr.tickOnce(); usleep(100_000) }
    #expect(r.starts.count == before, "the dropped pointer started nothing after the folder freed")
    #expect(r.state("trip") == "parked")
  }
}

extension WorkerRig {
  /// Ticks by hand until `cond` holds (a test that needs two things to happen in one beat drives the beats itself).
  fileprivate func until(_ cond: () -> Bool) -> Bool { wait(20) { mgr.tickOnce(); return cond() } }
}
