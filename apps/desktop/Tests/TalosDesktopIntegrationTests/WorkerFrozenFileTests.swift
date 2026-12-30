import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A workers.json that is there and cannot be read (no permission, a folder, torn text) is not guessed at: only a file confirmed missing,
/// or a zero-byte one, starts an empty list. Anything else freezes the supervisor: nothing written, started or stopped, the file read
/// again each beat, adopted when it reads (session ids kept). The owner is told once, in the default thread, and a thread whose saved
/// session was set aside as unreadable is never started. Real private tmux and the fake claude.
@Suite("Option C: workers.json frozen when it cannot be read", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerFrozenFileTests {
  static let sid = WorkerUnreadableRecordsTests.sidTrip

  static func goodFile(_ r: WorkerRig) -> String {
    """
    {"v":1,"supervisor":{"pid":1,"heartbeat_at":"2026-10-30T00:00:00.000Z","workers_supported":true,"main_pane_pid":0},
     "threads":{"trip":{"state":"parked","tmux":"t-trip","cwd":"\(r.agentDir)","session_id":"\(sid)"}}}
    """
  }

  static func path(_ r: WorkerRig) -> String { r.talosHome + "/workers.json" }
  static func bytes(_ r: WorkerRig) -> Data? { FileManager.default.contents(atPath: path(r)) }
  /// Past the heartbeat (the test sets it to 0.05 s), so a write that was going to happen has happened.
  static func pastTheHeartbeat(_ r: WorkerRig) {
    usleep(150_000)
    r.mgr.tickOnce()
  }

  static func rig(audit: Bool = true) throws -> WorkerRig {
    let r = try WorkerRig(threads: ["trip"])
    if audit { r.mgr.tune { $0.auditLogPath = r.lookAuditPath } }
    return r
  }

  /// The fault: a file the app user cannot read read as "no file", and the first heartbeat replaced it (the folder is writable, so the
  /// rename succeeds) with an empty list: every saved session id lost.
  @Test func aFileNoPermissionToReadIsNeverReplaced() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    try Self.goodFile(r).write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    let original = try #require(Self.bytes(r))
    r.mgr.tune { $0.heartbeat = 0.05 }
    chmod(Self.path(r), 0)
    r.firstTick()
    try r.wake("trip")
    r.ticksPass()
    Self.pastTheHeartbeat(r)
    chmod(Self.path(r), 0o600)
    #expect(Self.bytes(r) == original, "the unreadable file was written over")
    #expect(r.starts.isEmpty, "nothing starts while it is frozen")
    #expect(r.allEvents.filter { $0 == .fileUnreadable }.count == 1)
    r.mgr.stopAll()
    #expect(Self.bytes(r) == original, "Quit and stop saved over it")
  }

  /// It reads again: adopted as a launch would, session ids kept, the supervisor unfreezes and a wake starts the thread.
  @Test func aFileThatReadsAgainIsAdoptedWithItsSessionsAndUnfreezes() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    try Self.goodFile(r).write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    chmod(Self.path(r), 0)
    r.firstTick()
    r.ticksPass(2)
    #expect(r.entry("trip") == nil)
    chmod(Self.path(r), 0o600)
    r.mgr.tickOnce()
    #expect(r.entry("trip")?.session_id == Self.sid, "adopted with its session id")
    #expect(r.allEvents.filter { $0 == .fileReadable }.count == 1, "the app is told, so its notice about the file ends")
    try r.wake("trip")
    #expect(r.wait(20) { r.mgr.tickOnce(); return r.up("trip") }, "\(r.why("trip"))")
    #expect(r.starts.count == 1, "started once the file read")
  }
}
