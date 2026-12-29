import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// The Mac halves of fixes the Linux supervisor already has, through the real seams: a private tmux server (`talos-test-…`, never
/// `-L talos`), the fake claude, a fake HOME with a fake `.claude.json`, and a fake Talos home. The owner's own Claude config, tmux and
/// bridge are never touched. Run: bash apps/desktop/scripts/test.sh --filter WorkerTwins
private let scenario = "review-worker.sh"

extension WorkerRig {
  /// The rig for these tests: the fence world, numbered argv dumps, notices kept in `log`, a short settle time and an audit log.
  static func twins(projects: [String] = ["proj-a", "proj-b"], settle: Double = 1) throws -> (WorkerRig, NoticeLog) {
    let r = try WorkerRig(scenario: scenario)
    r.env["FAKE_ARGV_DUMP"] = r.root + "/argv"
    r.env["FAKE_STATE_DIR"] = r.root + "/fake-state"
    try r.fenceWorld(projects: projects)
    let log = NoticeLog()
    r.manager(busyWindow: 0.5)
    r.trackNotices(log)
    r.mgr.tune {
      $0.launchChangeSettle = settle
      $0.auditLogPath = r.root + "/audit.log"
    }
    return (r, log)
  }

  var auditLines: [String] { lines(root + "/audit.log") }

  /// `par` (its `session_opts` as JSON text, `extra` as more keys of the thread) and its sub-thread `sub` in `subCwd`.
  func subConfig(parentOpts: String, parentExtra: String = "", subCwd: String) throws {
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},
    {"id":"par","kind":"fixed","session":"dedicated","session_opts":\(parentOpts)\(parentExtra)},
    {"id":"sub","kind":"fixed","session":"dedicated","parent_id":"par","session_opts":{"cwd":"\(subCwd)"}}]}
    """.write(toFile: talosHome + "/config.json", atomically: true, encoding: .utf8)
  }
}

@Suite("Worker twins: launch", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerTwinsLaunchTests {

  /// 3, the link case: a link where the generated folder would be is not ours to follow, so nothing behind it is removed.
  @Test func aLinkInTheWayIsNeverFollowedToRemoveAFile() throws {
    let (r, _) = try WorkerRig.twins()
    defer { r.teardown() }
    let elsewhere = r.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    try "keep me".write(toFile: elsewhere + "/mcp.json", atomically: true, encoding: .utf8)
    try FileManager.default.createDirectory(atPath: r.talosHome + "/workers/trip", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: r.talosHome + "/workers/trip/mcp", withDestinationPath: elsewhere)
    try r.fenceConfig()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(FileManager.default.fileExists(atPath: elsewhere + "/mcp.json"), "a file behind a link was removed")
    #expect(r.auditLines.contains { $0.contains("worker_mcp_config_kept thread=trip") }, "\(r.auditLines)")
  }
}

@Suite("Worker twins: a setting that cannot be read", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerTwinsUnreadTests {
  /// 5a. A hand edit garbles the folder and narrows the list. The list restarts the session; the start must not resume in the agent
  /// folder (the default the garbled field reads as): it fails naming the field, and the conversation is kept.
  @Test func anUnreadFolderWithANarrowedListFailsTheStartNamingTheFieldAndKeepsTheConversation() throws {
    let (opts, field) = (#"{"cwd":5,"mcp_allow":[]}"#, "session_opts.cwd")
    let (r, _) = try WorkerRig.twins()
    defer { r.teardown() }
    try r.fenceConfig(#"{"cwd":"\#(r.home)/proj-a"}"#)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let sid = try #require(r.entry("trip")?.session_id)
    try r.fenceConfig(opts)
    #expect(r.wait(15) { r.state("trip") == "failed" }, "\(opts): \(r.why("trip"))")
    let error = r.entry("trip")?.error
    #expect(error?.code == "start_failed", "\(String(describing: error))")
    #expect(error?.detail?.contains("the thread's \(field) cannot be read") == true, "\(String(describing: error))")
    #expect(r.entry("trip")?.session_id == sid && r.entry("trip")?.previous_ids == [], "the conversation was not kept")
    #expect(r.starts.count == 1, "a second session was started: \(r.starts)")
    // put right and restarted: the same conversation, in its own folder
    try r.fenceConfig(#"{"cwd":"\#(r.home)/proj-a","mcp_allow":[]}"#)
    try r.wakeFile("trip", action: "restart", reason: "control")
    #expect(r.wait(15) { r.starts.count == 2 && r.up("trip") }, "\(r.why("trip"))")
    #expect(r.argv(2).suffix(2) == ["--resume", sid], "\(r.argv(2))")
    #expect(r.entry("trip")?.cwd == r.home + "/proj-a")
  }
}

@Suite("Worker twins: a running sub-thread the rules would not start", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerTwinsSubParkTests {
  /// `par` in `home/par`, `sub` in `home/par/s`, started and up.
  func running(settle: Double = 1, subCwd: String = "/par/s") throws -> WorkerRig {
    let (r, _) = try WorkerRig.twins(projects: ["par", "moved"], settle: settle)
    try r.subConfig(parentOpts: #"{"cwd":"\#(r.home)/par"}"#, subCwd: r.home + subCwd)
    r.mgr.startTicking()
    try r.wake("sub")
    #expect(r.wait(10) { r.up("sub") }, "\(r.why("sub"))")
    #expect(r.wait(3) { r.entry("sub")?.launched != nil })
    return r
  }

  /// 7, the orphan park: the parent is archived. The sub-thread's launch signature has not changed, so nothing restarted it before.
  @Test func aSubThreadWhoseParentIsArchivedIsParkedAndItsNextStartIsRefusedWithTheReason() throws {
    let r = try running()
    defer { r.teardown() }
    let sid = try #require(r.entry("sub")?.session_id)
    try r.subConfig(parentOpts: #"{"cwd":"\#(r.home)/par"}"#, parentExtra: #","archived":true"#, subCwd: r.home + "/par/s")
    #expect(r.wait(15) { r.state("sub") == "parked" }, "it ran on: \(r.why("sub"))")
    #expect(r.auditLines.filter { $0.contains("worker_sub_refused thread=sub") }.count == 1, "\(r.auditLines)")
    #expect(r.starts.count == 1, "no restart is queued")
    #expect(r.entry("sub")?.session_id == sid)
    try r.wake("sub")
    #expect(r.wait(10) { r.state("sub") == "failed" }, "\(r.why("sub"))")
    #expect(r.entry("sub")?.error?.code == "start_failed")
    #expect(r.entry("sub")?.error?.detail?.contains("the parent thread is not there anymore") == true, "\(String(describing: r.entry("sub")?.error))")
    #expect(r.starts.count == 1)
  }

  /// 7: with no record of its launch (an older build's entry), the folder the session really runs in is fenced too.
  @Test func withNoLaunchRecordTheFolderItReallyRunsInIsFenced() throws {
    let r = try running()
    defer { r.teardown() }
    r.mgr.detach()
    var f = try #require(r.fileOnDisk)
    f.threads["sub"]?.launched = nil
    try f.encoded().write(to: URL(fileURLWithPath: r.talosHome + "/workers.json"))
    // the parent moved onto the folder the session really runs in (home/par/s) and the sub-thread's setting moved inside it
    try FileManager.default.createDirectory(atPath: r.home + "/par/s/x", withIntermediateDirectories: true)
    try r.subConfig(parentOpts: #"{"cwd":"\#(r.home)/par/s"}"#, subCwd: r.home + "/par/s/x")
    r.manager(busyWindow: 0.5)
    r.mgr.tune {
      $0.launchChangeSettle = 1
      $0.auditLogPath = r.root + "/audit.log"
    }
    r.firstTick()
    r.mgr.startTicking()
    #expect(r.wait(15) { r.auditLines.contains { $0.contains("worker_sub_refused thread=sub") } }, "\(r.why("sub")) \(r.auditLines)")
    #expect(r.wait(15) { r.state("sub") == "parked" }, "\(r.why("sub"))")
    #expect(r.starts.count == 1, "parked for good, not restarted")
  }
}

/// 8. No thread session under a Main narrowed beyond a worker's reach: restricted mode, CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG, safe mode
/// and bare mode. A worker's environment drops all four switches (`WorkerSpec.build` scrubs every CLAUDE_CODE_* variable not on the keep
/// list) and its arguments never carry the flags, so a worker cannot be held to any of them: every start is refused, before it takes a
/// slot, and the thread is told once, naming the mode, with the way out.
private enum NarrowedModes {
  static let restricted = "restricted mode (--restricted or CLAUDE_CODE_RESTRICTED)"
  static let safe = "safe mode (--safe-mode or CLAUDE_CODE_SAFE_MODE)"
}

/// 8, Main's side: what the main session was really launched with is published, for the worker manager to read.
@Suite("Worker twins: Main says which narrowing mode it runs in", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerTwinsMainNarrowedStatusTests {

  /// The same for a switch in its environment: read from the process where the system allows it, and where it does not, a launch
  /// that is not the one the settings name is not known to be in no mode. Either way it is not "none".
  @Test func aMainFoundRunningWithASwitchTheSettingsNoLongerHaveIsNeverReadAsNotNarrowed() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh", env: ["CLAUDE_CODE_SAFE_MODE": "1"])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.status.childPid != nil })
    #expect(r.sup.status.mainNarrowed == NarrowedModes.safe)
    r.sup.detach()
    var c = r.config
    c.env["CLAUDE_CODE_SAFE_MODE"] = nil
    try ConfigFile.save(c, to: r.configPath)
    r.makeSupervisor()
    r.sup.startTicking()
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.sup.status.childPid != nil }, "\(r.sup.status)")
    let mode = r.sup.status.mainNarrowed
    #expect(mode == NarrowedModes.safe || mode == MainNarrowed.unknown, "read as not narrowed: \(String(describing: mode))")
  }
}

/// From the review of these changes.
@Suite("Worker twins: review", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerTwinsReviewTests {

  /// R1-2. A session already running when Main becomes narrowed is parked after its turn and its thread is told; its next start is
  /// refused. And (R1-8) a refusal after a start that ran is a new one: it is told again.
  @Test func aSessionAlreadyRunningWhenMainBecomesNarrowedIsParkedAndTold() throws {
    let (r, log) = try WorkerRig.twins()
    defer { r.teardown() }
    r.mgr.tune { $0.noticeDebounce = 0 }
    try r.fenceConfig()
    r.mgr.mainRunsNarrowed = { NarrowedModes.restricted }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "failed" }, "\(r.why("trip"))")
    #expect(r.wait(5) { log.all.count == 1 })
    r.mgr.mainRunsNarrowed = { nil }
    try r.wakeFile("trip", action: "restart", reason: "control")
    #expect(r.wait(15) { r.up("trip") }, "\(r.why("trip"))")
    // Main is restarted into safe mode while the thread's session runs
    r.mgr.mainRunsNarrowed = { NarrowedModes.safe }
    #expect(r.wait(15) { r.state("trip") == "parked" }, "the session ran on, wider than Main: \(r.why("trip"))")
    #expect(r.wait(5) { log.all.contains { $0.text == MainNarrowed.line(NarrowedModes.safe) } }, "\(log.all)")
    #expect(r.auditLines.contains { $0.contains("worker_parked_main_narrowed thread=trip") })
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "failed" }, "\(r.why("trip"))")
    #expect(r.starts.count == 1)
  }
}
