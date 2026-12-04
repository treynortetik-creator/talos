import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// A thread parked in one folder and set to another is a new conversation when its next message wakes it: Claude Code keeps a
/// conversation under the folder it ran in, so `--resume <old id>` in the new folder finds nothing. The same change on a thread that is
/// running already started a fresh one (`checkLaunchChanges`). Real private tmux and the fake claude.
@Suite("Option C: a parked thread moved to another folder starts a new conversation", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerMovedFolderTests {
  /// "trip" ran in `a` and is parked; the config now says `b` when `moveTo` is set, else still `a`.
  private func parked(moveTo: Bool) throws -> (WorkerRig, old: String, b: String, log: NoticeLog) {
    let r = try WorkerRig(threads: ["trip"])
    r.env["FAKE_ARGV_DUMP"] = r.root + "/argv"  // each start's argv, numbered by the start count below
    r.env["FAKE_STATE_DIR"] = r.root + "/fake-state"
    let log = NoticeLog()
    r.manager(busyWindow: 0.5)
    r.trackNotices(log)
    let a = r.root + "/home/a", b = r.root + "/home/b"
    for d in [a, b] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    try r.writeConfig(maxLive: 3, threads: [("trip", a)])
    r.mgr.tune { $0.auditLogPath = r.lookAuditPath }
    try r.wake("trip")
    #expect(r.go { r.up("trip") }, "\(r.why("trip"))")
    let old = try #require(r.entry("trip")?.session_id)
    try r.wake("trip", action: "park", ids: [])
    #expect(r.go { r.state("trip") == "parked" }, "\(r.why("trip"))")
    if moveTo { try r.writeConfig(maxLive: 3, threads: [("trip", b)]) }
    return (r, old, b, log)
  }

  @Test func theWakeStartsAFreshConversationInTheNewFolderAndKeepsTheOldIdInItsHistory() throws {
    let (r, old, b, log) = try parked(moveTo: true)
    defer { r.teardown() }
    try r.wake("trip")
    #expect(r.go { r.up("trip") }, "\(r.why("trip"))")
    let e = try #require(r.entry("trip"))
    // the launch asked for the new id, never to resume the old one
    let argv = (try? String(contentsOfFile: r.root + "/argv.2", encoding: .utf8)) ?? ""
    #expect(argv.contains("[--session-id]") || argv.contains("[--session-id="), "no --session-id: \(argv)")
    #expect(!argv.contains("--resume"), "resumed: \(argv)")
    #expect(argv.contains(e.session_id ?? "-") && !argv.contains(old), "\(argv)")
    // the thread is told about its new folder once, however long it then runs
    let told = { log.all.filter { $0.thread == "trip" && $0.text == LaunchChange.folderLine() }.count }
    #expect(r.go { told() == 1 }, "never told: \(log.all)")
    for _ in 0..<10 { r.mgr.tickOnce() }
    #expect(told() == 1, "told more than once: \(log.all)")
    #expect(e.session_id != nil && e.session_id != old, "the launch in the new folder resumed the old conversation id")
    #expect(e.previous_ids.contains(old), "the old id is kept in the history: \(e.previous_ids)")
    let real = realpath(b, nil).map { p -> String in
      defer { free(p) }
      return String(cString: p)
    }
    #expect(e.launched?.cwd == real, "\(String(describing: e.launched?.cwd))")
  }

  /// Control: the same park and wake in the same folder resumes the same conversation.
  @Test func theSameFolderResumesTheSameConversation() throws {
    let (r, old, _, log) = try parked(moveTo: false)
    defer { r.teardown() }
    try r.wake("trip")
    #expect(r.go { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.entry("trip")?.session_id == old)
    #expect(r.entry("trip")?.previous_ids.contains(old) != true)
    #expect(!log.all.contains { $0.text == LaunchChange.folderLine() }, "no folder line without a move")
  }
}

extension WorkerRig {
  /// Ticks until `cond` holds.
  fileprivate func go(_ cond: () -> Bool) -> Bool { wait(20) { mgr.tickOnce(); return cond() } }
}
