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


  /// The fault: the clean-up looked at the folder the parked session LAST ran in (free), cleared the error and published "parked", and
  /// the next message hit the same conflict.
  @Test func aThreadMovedIntoABusyFolderStaysFailedWhileItsOldFolderIsFree() throws {
    let (r, _, _) = try Self.movedIntoABusyFolder()
    defer { r.teardown() }
    for _ in 0..<12 { r.mgr.tickOnce(); usleep(100_000) }  // many ticks
    #expect(r.state("trip") == "failed", "cleared against the old folder: \(r.why("trip"))")
    #expect(r.entry("trip")?.error?.code == "folder_claimed")
    #expect(!r.audited.contains("worker_folder_free"), "said nothing while the folder is held")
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

  /// The owner moves the failed thread to a free folder: it is free at the next tick, with no holder having left.
  @Test func movingTheThreadToAFreeFolderFreesIt() throws {
    let (r, busy, free) = try Self.movedIntoABusyFolder()
    defer { r.teardown() }
    try r.writeConfig(maxLive: 3, threads: [("aa", busy), ("trip", free)])
    #expect(r.until { r.state("trip") == "parked" }, "\(r.why("trip"))")
    #expect(r.entry("trip")?.error == nil)
    #expect(r.audited.contains("worker_folder_free thread=trip"))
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

  /// The pointer's own check (WorkerWakes.swift `perform`), apart from the beat's: the holder leaves AFTER the beat's re-check has run
  /// and before the wake is handled, so the thread is still failed when its pointer arrives, with its folder free by then.
  @Test func aPointerChecksTheFolderAgainWhenTheHolderLeftAfterTheBeatsCheck() throws {
    let (r, _, _) = try Self.movedIntoABusyFolder()
    defer { r.teardown() }
    let before = r.starts.count
    final class Armed: @unchecked Sendable { var on = true }
    let armed = Armed()
    let m = try #require(r.mgr)
    m.stepHook = { [unowned m] name in
      guard name == "wakes.reviveOwed", armed.on else { return }  // after freeFolderClaims, before the wakes are taken
      armed.on = false
      m.rt["aa"]?.entry.state = "parked"
    }
    try r.wake("trip")
    m.tickOnce()
    #expect(!armed.on, "the hook ran between the beat's check and the wakes")
    #expect(r.until { r.up("trip") }, "the pointer found its folder free and started the thread: \(r.why("trip"))")
    #expect(r.starts.count == before + 1)
    #expect(r.audited.contains("worker_folder_free thread=trip"))
  }

  /// A thread whose settings are not known is never freed on a guess: out of the config, or the config never readable.
  @Test func nothingIsFreedWhileTheThreadsSettingsAreUnavailable() throws {
    let (r, busy, _) = try Self.movedIntoABusyFolder()
    defer { r.teardown() }
    try r.writeConfig(maxLive: 3, threads: [("aa", busy)])  // trip is no longer a thread of its own
    try r.wake("aa", action: "park", ids: [])
    #expect(r.until { r.state("aa") == "parked" }, "\(r.why("aa"))")
    for _ in 0..<10 { r.mgr.tickOnce(); usleep(100_000) }
    #expect(r.state("trip") == "failed")
    #expect(r.entry("trip")?.error?.code == "folder_claimed")
    #expect(!r.audited.contains("worker_folder_free"))
  }

  @Test func nothingIsFreedWhileTheConfigHasNeverBeenReadable() throws {
    let r = try WorkerRig(threads: ["trip"])
    defer { r.teardown() }
    let old = ISOTime.string(Date().timeIntervalSince1970 - 60)
    try """
    {"v":1,"supervisor":{"pid":1,"heartbeat_at":"\(old)","workers_supported":true,"main_pane_pid":0},
     "threads":{"trip":{"state":"failed","tmux":"t-trip","cwd":"\(r.agentDir)/elsewhere",
       "error":{"code":"folder_claimed","detail":"another thread session works in x","at":"\(old)"}}}}
    """.write(toFile: r.talosHome + "/workers.json", atomically: true, encoding: .utf8)
    chmod(r.talosHome + "/config.json", 0)
    defer { chmod(r.talosHome + "/config.json", 0o600) }
    r.mgr.tune { $0.auditLogPath = r.lookAuditPath }
    r.firstTick()
    for _ in 0..<8 { r.mgr.tickOnce(); usleep(100_000) }
    #expect(r.state("trip") == "failed")
    #expect(r.entry("trip")?.error?.code == "folder_claimed")
    #expect(!r.audited.contains("worker_folder_free"))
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
